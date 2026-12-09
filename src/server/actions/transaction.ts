// 거래(수입/지출) CRUD 서버 액션
// - 거래+잔액 변경은 DB 트랜잭션으로 원자성 보장
// - FOR UPDATE 비관적 락으로 동시성 제어
// - 변경 후 revalidateTransactionPages로 캐시 무효화
// - 읽기 전용 함수는 unstable_cache로 DB 쿼리 결과를 캐싱
"use server";

import { unstable_cache } from "next/cache";
import { and, eq, gte, lt, lte, ilike, ne, sql, desc, type SQL } from "drizzle-orm";

import { getAuthUserIdOrThrow } from "@/server/auth";
import { db } from "@/server/db";
import { transactions, categories, recurringTransactions, accounts } from "@/server/db/schema";
import type { ParsedTransaction } from "@/server/llm/types";
import { applyOwnedAccountBalance, applyOwnedTransfer, requireOwnedAccount, requireOwnedCategory } from "@/server/lib/account-ledger";
import { encryptNullable, decryptNullable, decryptString } from "@/server/lib/crypto";
import {
	createSingleTransactionSchema,
	createTransferSchema,
	firstSchemaError,
	parsedTransactionSchema,
	sanitizeActionError,
	updateTransactionSchema,
	uuidSchema,
} from "@/server/validation/write-schemas";
import type { Transaction, MonthlySummary, CategoryBreakdown, DailyExpense, Category } from "@/types";
import { revalidateTransactionPages, tenantCacheTag } from "@/lib/cache-keys";
import { getMonthDateRange, requireIncomeExpenseType } from "@/lib/format";

const getAuthUserId = getAuthUserIdOrThrow;

function normalizeCategoryName(name: string): string {
	return name.trim().replace(/\s+/g, " ");
}

function categoryKey(type: "income" | "expense", name: string): string {
	return `${type}:${normalizeCategoryName(name)}`;
}

function defaultCategoryName(type: "income" | "expense"): string {
	return type === "income" ? "기타 수입" : "기타 지출";
}

function defaultCategoryIcon(type: "income" | "expense"): string {
	return type === "income" ? "💵" : "📦";
}

function normalizeDescription(value: string): string {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

interface ExistingRecurringSignature {
	type: "income" | "expense";
	amount: number;
	description: string;
	categoryId: string | null;
	dayOfMonth: number;
}

function isRecurringDuplicate(
	candidate: ExistingRecurringSignature,
	existingList: ExistingRecurringSignature[],
): boolean {
	return existingList.some((row) => {
		if (row.type !== candidate.type) return false;
		if (row.amount !== candidate.amount) return false;
		if (normalizeDescription(row.description) !== normalizeDescription(candidate.description)) return false;
		if ((row.categoryId ?? null) !== (candidate.categoryId ?? null)) return false;
		return Math.abs(row.dayOfMonth - candidate.dayOfMonth) <= 1;
	});
}

export async function createTransactions(
	items: ParsedTransaction[],
	originalInput: string,
): Promise<{ success: true; count: number; message?: string } | { success: false; error: string }> {
	try {
		const parsedItems = parsedTransactionSchema.array().min(1).safeParse(items);
		if (!parsedItems.success) {
			return { success: false, error: firstSchemaError(parsedItems.error) };
		}
		items = parsedItems.data;

		const userId = await getAuthUserId();
		if (items.length === 0) {
			return { success: false, error: "저장할 거래가 없습니다." };
		}

		const normalizedItems = items.map((item) => {
			// 파서가 비워 두거나 공백만 돌려준 필드는 저장 직전에 한 번 더 정규화해
			// 카테고리/설명 누락 때문에 저장이 갈라지지 않게 막는다.
			const normalizedCategory = normalizeCategoryName(item.category || defaultCategoryName(item.type));
			const finalCategory = normalizedCategory || defaultCategoryName(item.type);
			return {
				...item,
				category: finalCategory,
				description: item.description.trim() || finalCategory,
			};
		});
		// 파싱 결과를 저장 가능한 형태로 다듬는 1차 정규화 단계다.
		// 이후 카테고리 보정, 일반 거래 저장, recurring 후보화가 모두 이 배열을 기준으로 진행된다.

		// 1) 기존 카테고리 로드
		let userCategories = await db
			.select({ id: categories.id, name: categories.name, type: categories.type })
			.from(categories)
			.where(eq(categories.userId, userId));

		let categoryMap = new Map(
			userCategories.map((c) => [categoryKey(requireIncomeExpenseType(c.type), c.name), c.id]),
		);

		// AI 추천 카테고리가 DB에 없으면 자동 생성하여 UX 끊김 방지
		const missingMap = new Map<string, { name: string; type: "income" | "expense" }>();
		for (const item of normalizedItems) {
			const key = categoryKey(item.type, item.category);
			if (!categoryMap.has(key)) {
				missingMap.set(key, { name: item.category, type: item.type });
			}
		}

		if (missingMap.size > 0) {
			// 확인 시트에서 추천 카테고리를 그대로 저장하더라도
			// 최종 저장 시점에는 카테고리 미존재 오류로 끊기지 않게 서버에서 한 번 더 보정한다.
			// 누락된 카테고리 일괄 삽입
			await db
				.insert(categories)
				.values(
					Array.from(missingMap.values()).map((cat, index) => ({
						userId,
						name: cat.name,
						type: cat.type,
						icon: defaultCategoryIcon(cat.type),
						sortOrder: userCategories.length + index,
						isDefault: false,
					})),
				)
				.onConflictDoNothing({
					target: [categories.userId, categories.type, categories.name],
				});

			// 최신화된 맵 재구축
			userCategories = await db
				.select({ id: categories.id, name: categories.name, type: categories.type })
				.from(categories)
				.where(eq(categories.userId, userId));
			categoryMap = new Map(
				userCategories.map((c) => [categoryKey(requireIncomeExpenseType(c.type), c.name), c.id]),
			);
		}

		const regularValues = normalizedItems
			.filter((item) => !item.isRecurring)
			.map((item) => ({
				userId,
				categoryId: categoryMap.get(categoryKey(item.type, item.category)) ?? null,
				accountId: item.accountId ?? null,
				type: item.type,
				amount: item.amount,
				description: item.description,
				originalInput: encryptNullable(originalInput),
				date: item.date,
				isRecurring: false,
			}));

		const recurringCandidates = normalizedItems
			.filter((item) => item.isRecurring)
			.map((item) => {
				// dayOfMonth가 비정상 값으로 들어와도 recurring rule이 깨지지 않게 1~31 범위로 보정한다.
				const day = item.dayOfMonth ?? Number(item.date.split("-")[2]);
				const dayOfMonth = Math.max(1, Math.min(31, day));
				return {
					userId,
					categoryId: categoryMap.get(categoryKey(item.type, item.category)) ?? null,
					type: item.type,
					amount: item.amount,
					description: item.description,
					dayOfMonth,
					isActive: true,
					date: item.date,
				};
			});
		// recurring 항목은 일반 거래와 분리해 규칙 row와 이번 달 즉시 반영분을 함께 만들 준비를 한다.

		// 중복 판정, 거래/규칙 insert, 계좌 잔액 반영을 같은 트랜잭션에 묶어
		// 부분 저장과 TOCTOU를 막는다.
		// 트랜잭션 내부에서 중복 판정 + 삽입을 원자적으로 수행 (TOCTOU 방지)
		const savedCount = await db.transaction(async (tx) => {
			// 기존 고정거래 조회 (트랜잭션 내에서 일관된 스냅샷)
			const existingRecurring = await tx
				.select({
					type: recurringTransactions.type,
					amount: recurringTransactions.amount,
					description: recurringTransactions.description,
					categoryId: recurringTransactions.categoryId,
					dayOfMonth: recurringTransactions.dayOfMonth,
				})
				.from(recurringTransactions)
				.where(and(eq(recurringTransactions.userId, userId), eq(recurringTransactions.isActive, true)));

			const existingSignatures: ExistingRecurringSignature[] = existingRecurring.map((row) => ({
				type: requireIncomeExpenseType(row.type),
				amount: Number(row.amount),
				description: row.description,
				categoryId: row.categoryId,
				dayOfMonth: row.dayOfMonth,
			}));

			const dedupedRecurring: typeof recurringCandidates = [];
			for (const candidate of recurringCandidates) {
				const signature: ExistingRecurringSignature = {
					type: candidate.type,
					amount: candidate.amount,
					description: candidate.description,
					categoryId: candidate.categoryId,
					dayOfMonth: candidate.dayOfMonth,
				};

				if (!isRecurringDuplicate(signature, existingSignatures)) {
					// 같은 요청 안에서도 중복 후보가 여러 번 들어올 수 있으므로
					// insert 전에 메모리 시그니처를 즉시 갱신해 중복 등록을 막는다.
					dedupedRecurring.push(candidate);
					existingSignatures.push(signature);
				}
			}

			if (regularValues.length > 0) {
				const uniqueAccountIds = [...new Set(
					regularValues
						.map((item) => item.accountId)
						.filter((accountId): accountId is string => Boolean(accountId)),
				)];
				for (const accountId of uniqueAccountIds) {
					await requireOwnedAccount(tx, userId, accountId);
				}

				await tx.insert(transactions).values(regularValues);
				for (const item of regularValues) {
					await applyOwnedAccountBalance(tx, {
						userId,
						accountId: item.accountId,
						transactionType: item.type,
						amount: item.amount,
					});
				}
			}

			if (dedupedRecurring.length > 0) {
				await tx.insert(recurringTransactions).values(
					dedupedRecurring.map((item) => ({
						userId: item.userId,
						categoryId: item.categoryId,
						type: item.type,
						amount: item.amount,
						description: item.description,
						dayOfMonth: item.dayOfMonth,
						isActive: true,
					})),
				);

				await tx.insert(transactions).values(
					dedupedRecurring.map((item) => ({
						userId: item.userId,
						categoryId: item.categoryId,
						type: item.type,
						amount: item.amount,
						description: item.description,
						originalInput: encryptNullable(originalInput),
						date: item.date,
						memo: encryptNullable("고정 거래 자동 생성"),
						isRecurring: true,
					})),
				);
				// 반복 규칙과 이번 달 즉시 반영분을 같이 남겨야
				// 현재 월 집계와 다음 달 자동 생성 기준이 동시에 유지된다.
				// 고정 거래는 "자동 생성된 이번 달 거래"와 "반복 규칙"을 함께 남겨야 한다.
				// 그래야 현재 월 집계에 즉시 반영되면서도 다음 달 자동 생성의 기준을 유지할 수 있다.
			}

			return regularValues.length + dedupedRecurring.length;
		});

		// 모든 항목이 중복으로 제거된 경우 사용자에게 원인 안내
		if (savedCount === 0) {
			const skippedRecurring = recurringCandidates.length - 0;
			if (skippedRecurring > 0) {
				return { success: true, count: 0, message: `고정 거래 ${skippedRecurring}건이 이미 등록되어 있어 건너뛰었습니다.` };
			}
		}

		revalidateTransactionPages(userId);
		return { success: true, count: savedCount };
	} catch (e) {
		return { success: false, error: sanitizeActionError(e, "저장에 실패했습니다.", "createTransactions") };
	}
}

export interface TransactionFilters {
	type?: "income" | "expense";
	categoryId?: string;
	minAmount?: number;
	maxAmount?: number;
	query?: string;
}

// DB 쿼리 실체 — 캐시 래퍼와 필터 경로 양쪽에서 재사용한다.
async function queryTransactions(userId: string, month: string, filters?: TransactionFilters): Promise<Transaction[]> {
	// 월별 조회는 `[이번 달 1일, 다음 달 1일)` 반열린 구간으로 계산해 말일/타임존 경계 오차를 줄인다.
	const { startDate, nextMonthStart: nextMonth } = getMonthDateRange(month);

	const conditions: SQL[] = [
		eq(transactions.userId, userId),
		gte(transactions.date, startDate),
		lt(transactions.date, nextMonth),
	];

	if (filters?.type) {
		conditions.push(eq(transactions.type, filters.type));
	}
	if (filters?.categoryId) {
		conditions.push(eq(transactions.categoryId, filters.categoryId));
	}
	if (filters?.minAmount !== undefined) {
		conditions.push(gte(transactions.amount, filters.minAmount));
	}
	if (filters?.maxAmount !== undefined) {
		conditions.push(lte(transactions.amount, filters.maxAmount));
	}
	if (filters?.query) {
		conditions.push(ilike(transactions.description, `%${filters.query}%`));
	}

	const rows = await db
		.select({
			id: transactions.id,
			userId: transactions.userId,
			categoryId: transactions.categoryId,
			accountId: transactions.accountId,
			type: transactions.type,
			amount: transactions.amount,
			description: transactions.description,
			date: transactions.date,
			memo: transactions.memo,
			isRecurring: transactions.isRecurring,
			createdAt: transactions.createdAt,
			updatedAt: transactions.updatedAt,
			categoryName: categories.name,
			categoryIcon: categories.icon,
			categoryType: categories.type,
			accountName: accounts.name,
			accountIcon: accounts.icon,
		})
		.from(transactions)
		.leftJoin(categories, eq(transactions.categoryId, categories.id))
		.leftJoin(accounts, eq(transactions.accountId, accounts.id))
		.where(and(...conditions))
		.orderBy(desc(transactions.date), desc(transactions.createdAt));

	return rows.map((row) => ({
		id: row.id,
		userId: row.userId,
		categoryId: row.categoryId,
		accountId: row.accountId,
		type: row.type,
		amount: row.amount,
		description: row.description,
		// 리스트 화면에서는 원문이 필요 없어서 null로 고정한다.
		originalInput: null,
		date: row.date,
		memo: decryptNullable(row.memo),
		isRecurring: row.isRecurring,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		category: row.categoryName
			? {
					id: row.categoryId!,
					name: row.categoryName,
					icon: row.categoryIcon!,
					type: requireIncomeExpenseType(row.categoryType!),
				}
			: null,
		account: row.accountName
			? {
					id: row.accountId!,
					name: decryptString(row.accountName),
					icon: row.accountIcon!,
				}
			: null,
	}));
}

export async function getTransactions(month: string, filters?: TransactionFilters): Promise<Transaction[]> {
	const userId = await getAuthUserId();
	// 필터가 있으면 캐시 우회 — 필터 조합이 다양해 캐시 키 폭발 방지
	if (filters && Object.keys(filters).length > 0) {
		return queryTransactions(userId, month, filters);
	}
	return unstable_cache(
		() => queryTransactions(userId, month),
		["transactions-list", userId, month],
		{
			tags: [
				tenantCacheTag(userId, "transactions"),
				tenantCacheTag(userId, "categories"),
				tenantCacheTag(userId, "accounts"),
			],
			revalidate: 60,
		},
	)();
}

async function queryMonthlySummary(userId: string, month: string): Promise<MonthlySummary> {
	const { startDate, nextMonthStart: nextMonth } = getMonthDateRange(month);

	const result = await db
		.select({
			type: transactions.type,
			total: sql<number>`coalesce(sum(${transactions.amount}), 0)`,
		})
		.from(transactions)
		.where(
			and(
				eq(transactions.userId, userId),
				gte(transactions.date, startDate),
				lt(transactions.date, nextMonth),
			),
		)
		.groupBy(transactions.type);

	let income = 0;
	let expense = 0;
	for (const row of result) {
		if (row.type === "income") income = Number(row.total);
		if (row.type === "expense") expense = Number(row.total);
	}

	return { income, expense, balance: income - expense };
}

export async function getMonthlySummary(month: string): Promise<MonthlySummary> {
	const userId = await getAuthUserId();
	return unstable_cache(
		() => queryMonthlySummary(userId, month),
		["monthly-summary", userId, month],
		{ tags: [tenantCacheTag(userId, "transactions")], revalidate: 60 },
	)();
}

export async function deleteTransaction(
	id: string,
): Promise<{ success: true } | { success: false; error: string }> {
	try {
		const parsedId = uuidSchema.safeParse(id);
		if (!parsedId.success) {
			return { success: false, error: firstSchemaError(parsedId.error) };
		}
		id = parsedId.data;
		const userId = await getAuthUserId();

		// 삭제 전 거래 정보 조회 (계좌 잔액 역산용)
		const [existing] = await db
			.select({
				accountId: transactions.accountId,
				transferAccountId: transactions.transferAccountId,
				type: transactions.type,
				amount: transactions.amount,
			})
			.from(transactions)
			.where(and(eq(transactions.id, id), eq(transactions.userId, userId)));

		if (!existing) {
			return { success: false, error: "거래를 찾을 수 없습니다." };
		}

		await db.transaction(async (tx) => {
			await tx
				.delete(transactions)
				.where(and(eq(transactions.id, id), eq(transactions.userId, userId)));

			if (existing.type === "transfer") {
				if (!existing.accountId || !existing.transferAccountId) {
					throw new Error("이체 계좌 정보가 없습니다.");
				}
				await applyOwnedTransfer(tx, {
					userId,
					fromAccountId: existing.accountId,
					toAccountId: existing.transferAccountId,
					amount: existing.amount,
					reverse: true,
				});
				return;
			}

			await applyOwnedAccountBalance(tx, {
				userId,
				accountId: existing.accountId,
				transactionType: existing.type,
				amount: existing.amount,
				reverse: true,
			});
		});

		revalidateTransactionPages(userId);
		return { success: true };
	} catch (e) {
		return { success: false, error: sanitizeActionError(e, "삭제에 실패했습니다.", "deleteTransaction") };
	}
}

export async function updateTransaction(
	id: string,
	data: {
		type?: "income" | "expense";
		categoryId?: string | null;
		accountId?: string | null;
		description?: string;
		amount?: number;
		date?: string;
		memo?: string | null;
	},
): Promise<{ success: true } | { success: false; error: string }> {
	try {
		const parsedId = uuidSchema.safeParse(id);
		if (!parsedId.success) {
			return { success: false, error: firstSchemaError(parsedId.error) };
		}
		id = parsedId.data;
		const parsed = updateTransactionSchema.safeParse(data);
		if (!parsed.success) {
			return { success: false, error: firstSchemaError(parsed.error) };
		}
		data = parsed.data;
		const userId = await getAuthUserId();

		// 이전 거래 정보 조회 (계좌 잔액 조정용)
		const [existing] = await db
			.select({
				accountId: transactions.accountId,
				type: transactions.type,
				amount: transactions.amount,
			})
			.from(transactions)
			.where(and(eq(transactions.id, id), eq(transactions.userId, userId)));

		if (!existing) {
			return { success: false, error: "거래를 찾을 수 없습니다." };
		}

		if (existing.type === "transfer") {
			return { success: false, error: "이체는 수정할 수 없습니다. 삭제 후 다시 입력해 주세요." };
		}

		const previousType = requireIncomeExpenseType(existing.type);
		const newType = requireIncomeExpenseType(data.type ?? previousType);
		const newAmount = data.amount ?? existing.amount;
		const newAccountId = data.accountId !== undefined ? data.accountId : existing.accountId;

		await db.transaction(async (tx) => {
			if (data.categoryId) {
				await requireOwnedCategory(tx, userId, data.categoryId);
			}
			if (newAccountId) {
				await requireOwnedAccount(tx, userId, newAccountId);
			}

			await tx
				.update(transactions)
				.set({
					...(data.type !== undefined && { type: data.type }),
					...(data.categoryId !== undefined && { categoryId: data.categoryId }),
					...(data.accountId !== undefined && { accountId: data.accountId }),
					...(data.description !== undefined && { description: data.description }),
					...(data.amount !== undefined && { amount: data.amount }),
					...(data.date !== undefined && { date: data.date }),
					...(data.memo !== undefined && { memo: encryptNullable(data.memo) }),
					updatedAt: new Date(),
				})
				.where(and(eq(transactions.id, id), eq(transactions.userId, userId)));

			await applyOwnedAccountBalance(tx, {
				userId,
				accountId: existing.accountId,
				transactionType: previousType,
				amount: existing.amount,
				reverse: true,
			});
			await applyOwnedAccountBalance(tx, {
				userId,
				accountId: newAccountId,
				transactionType: newType,
				amount: newAmount,
			});
		});

		revalidateTransactionPages(userId);
		return { success: true };
	} catch (e) {
		return { success: false, error: sanitizeActionError(e, "수정에 실패했습니다.", "updateTransaction") };
	}
}

async function queryUserCategories(userId: string): Promise<Category[]> {
	const rows = await db
		.select()
		.from(categories)
		.where(eq(categories.userId, userId))
		.orderBy(categories.sortOrder);

	return rows.map((row) => ({
		id: row.id,
		userId: row.userId,
		name: row.name,
		icon: row.icon,
		type: requireIncomeExpenseType(row.type),
		sortOrder: row.sortOrder,
		isDefault: row.isDefault,
	}));
}

export async function getUserCategories(): Promise<Category[]> {
	const userId = await getAuthUserId();
	return unstable_cache(
		() => queryUserCategories(userId),
		["user-categories", userId],
		{ tags: [tenantCacheTag(userId, "categories")], revalidate: 120 },
	)();
}

export async function createSingleTransaction(data: {
	type: "income" | "expense";
	categoryId: string | null;
	accountId?: string | null;
	description: string;
	amount: number;
	date: string;
	memo?: string;
}): Promise<{ success: true } | { success: false; error: string }> {
	try {
		const parsed = createSingleTransactionSchema.safeParse(data);
		if (!parsed.success) {
			return { success: false, error: firstSchemaError(parsed.error) };
		}
		data = parsed.data;
		const userId = await getAuthUserId();

		await db.transaction(async (tx) => {
			if (data.categoryId) {
				await requireOwnedCategory(tx, userId, data.categoryId);
			}

			await tx.insert(transactions).values({
				userId,
				categoryId: data.categoryId,
				accountId: data.accountId ?? null,
				type: data.type,
				amount: data.amount,
				description: data.description,
				date: data.date,
				memo: encryptNullable(data.memo ?? null),
			});

			await applyOwnedAccountBalance(tx, {
				userId,
				accountId: data.accountId,
				transactionType: data.type,
				amount: data.amount,
			});
		});

		revalidateTransactionPages(userId);
		return { success: true };
	} catch (e) {
		return { success: false, error: sanitizeActionError(e, "저장에 실패했습니다.", "createSingleTransaction") };
	}
}

export async function createTransfer(data: {
	fromAccountId: string;
	toAccountId: string;
	description: string;
	amount: number;
	date: string;
	memo?: string;
}): Promise<{ success: true } | { success: false; error: string }> {
	try {
		const parsed = createTransferSchema.safeParse(data);
		if (!parsed.success) {
			return { success: false, error: firstSchemaError(parsed.error) };
		}

		const userId = await getAuthUserId();

		await db.transaction(async (tx) => {
			await tx.insert(transactions).values({
				userId,
				accountId: parsed.data.fromAccountId,
				transferAccountId: parsed.data.toAccountId,
				type: "transfer",
				amount: parsed.data.amount,
				description: parsed.data.description,
				date: parsed.data.date,
				memo: encryptNullable(parsed.data.memo ?? null),
			});

			await applyOwnedTransfer(tx, {
				userId,
				fromAccountId: parsed.data.fromAccountId,
				toAccountId: parsed.data.toAccountId,
				amount: parsed.data.amount,
			});
		});

		revalidateTransactionPages(userId);
		return { success: true };
	} catch (e) {
		return { success: false, error: sanitizeActionError(e, "이체에 실패했습니다.", "createTransfer") };
	}
}

async function queryCategoryBreakdown(userId: string, month: string): Promise<CategoryBreakdown[]> {
	const { startDate, nextMonthStart: nextMonth } = getMonthDateRange(month);

	const rows = await db
		.select({
			categoryId: transactions.categoryId,
			categoryName: categories.name,
			categoryIcon: categories.icon,
			amount: sql<number>`coalesce(sum(${transactions.amount}), 0)`,
		})
		.from(transactions)
		.leftJoin(categories, eq(transactions.categoryId, categories.id))
		.where(
			and(
				ne(transactions.type, "transfer"),
				eq(transactions.userId, userId),
				eq(transactions.type, "expense"),
				gte(transactions.date, startDate),
				lt(transactions.date, nextMonth),
			),
		)
		.groupBy(transactions.categoryId, categories.name, categories.icon)
		.orderBy(sql`sum(${transactions.amount}) desc`);

	const totalExpense = rows.reduce((sum, row) => sum + Number(row.amount), 0);

	return rows.map((row) => ({
		categoryId: row.categoryId ?? "",
		categoryName: row.categoryName ?? "미분류",
		categoryIcon: row.categoryIcon ?? "📦",
		amount: Number(row.amount),
		percentage: totalExpense > 0 ? Math.round((Number(row.amount) / totalExpense) * 10000) / 100 : 0,
	}));
}

export async function getCategoryBreakdown(month: string): Promise<CategoryBreakdown[]> {
	const userId = await getAuthUserId();
	return unstable_cache(
		() => queryCategoryBreakdown(userId, month),
		["category-breakdown", userId, month],
		{
			tags: [tenantCacheTag(userId, "transactions"), tenantCacheTag(userId, "categories")],
			revalidate: 60,
		},
	)();
}

async function queryDailyExpenses(userId: string, startDate: string, endDate: string): Promise<DailyExpense[]> {
	const rows = await db
		.select({
			date: transactions.date,
			amount: sql<number>`coalesce(sum(${transactions.amount}), 0)`,
		})
		.from(transactions)
		.where(
			and(
				eq(transactions.userId, userId),
				eq(transactions.type, "expense"),
				gte(transactions.date, startDate),
				lt(transactions.date, endDate),
			),
		)
		.groupBy(transactions.date)
		.orderBy(transactions.date);

	return rows.map((row) => ({
		date: row.date,
		amount: Number(row.amount),
	}));
}

export async function getDailyExpenses(startDate: string, endDate: string): Promise<DailyExpense[]> {
	const userId = await getAuthUserId();
	return unstable_cache(
		() => queryDailyExpenses(userId, startDate, endDate),
		["daily-expenses", userId, startDate, endDate],
		{ tags: [tenantCacheTag(userId, "transactions")], revalidate: 60 },
	)();
}

async function queryMonthlyCalendarData(
	userId: string,
	month: string,
): Promise<Record<string, { income: number; expense: number }>> {
	const { startDate, nextMonthStart: nextMonth } = getMonthDateRange(month);

	const rows = await db
		.select({
			date: transactions.date,
			type: transactions.type,
			total: sql<number>`coalesce(sum(${transactions.amount}), 0)`,
		})
		.from(transactions)
		.where(
			and(
				eq(transactions.userId, userId),
				gte(transactions.date, startDate),
				lt(transactions.date, nextMonth),
			),
		)
		.groupBy(transactions.date, transactions.type);

	const result: Record<string, { income: number; expense: number }> = {};
	for (const row of rows) {
		if (!result[row.date]) {
			result[row.date] = { income: 0, expense: 0 };
		}
		if (row.type === "income" || row.type === "expense") {
			result[row.date][row.type] = Number(row.total);
		}
	}
	return result;
}

export async function getMonthlyCalendarData(month: string): Promise<Record<string, { income: number; expense: number }>> {
	const userId = await getAuthUserId();
	return unstable_cache(
		() => queryMonthlyCalendarData(userId, month),
		["monthly-calendar", userId, month],
		{ tags: [tenantCacheTag(userId, "transactions")], revalidate: 60 },
	)();
}
