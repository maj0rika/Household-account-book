"use server";

import { and, eq, gte, lt, sql, isNull } from "drizzle-orm";

import { getAuthUserIdOrThrow } from "@/server/auth";
import { db } from "@/server/db";
import { budgets, transactions, categories } from "@/server/db/schema";
import { requireOwnedCategory } from "@/server/lib/account-ledger";
import { revalidateBudgetPages } from "@/lib/cache-keys";
import { getMonthDateRange } from "@/lib/format";
import { firstSchemaError, sanitizeActionError, upsertBudgetSchema, uuidSchema } from "@/server/validation/write-schemas";

const getAuthUserId = getAuthUserIdOrThrow;

export interface Budget {
	id: string;
	categoryId: string | null;
	categoryName: string | null;
	categoryIcon: string | null;
	amount: number;
	month: string;
}

export interface BudgetWithSpent extends Budget {
	spent: number;
	percentage: number; // 0~100+
}

/**
 * 특정 월의 예산 목록 조회 (지출 실적 포함)
 */
export async function getBudgetsWithSpent(month: string): Promise<BudgetWithSpent[]> {
	const userId = await getAuthUserId();

	const { startDate, nextMonthStart: nextMonth } = getMonthDateRange(month);

	// 예산 조회와 지출 합계를 병렬로 실행
	const [budgetRows, spentRows] = await Promise.all([
		db
			.select({
				id: budgets.id,
				categoryId: budgets.categoryId,
				amount: budgets.amount,
				month: budgets.month,
				categoryName: categories.name,
				categoryIcon: categories.icon,
			})
			.from(budgets)
			.leftJoin(categories, eq(budgets.categoryId, categories.id))
			.where(
				and(
					eq(budgets.userId, userId),
					eq(budgets.month, month),
				),
			),
		db
			.select({
				categoryId: transactions.categoryId,
				total: sql<number>`coalesce(sum(${transactions.amount}), 0)`,
			})
			.from(transactions)
			.where(
				and(
					eq(transactions.userId, userId),
					eq(transactions.type, "expense"),
					gte(transactions.date, startDate),
					lt(transactions.date, nextMonth),
				),
			)
			.groupBy(transactions.categoryId),
	]);

	if (budgetRows.length === 0) return [];

	const spentMap = new Map(spentRows.map((r) => [r.categoryId, Number(r.total)]));
	const totalSpent = spentRows.reduce((sum, r) => sum + Number(r.total), 0);

	return budgetRows.map((b) => {
		const spent = b.categoryId === null ? totalSpent : (spentMap.get(b.categoryId) ?? 0);
		return {
			id: b.id,
			categoryId: b.categoryId,
			categoryName: b.categoryId === null ? "전체" : (b.categoryName ?? "미분류"),
			categoryIcon: b.categoryId === null ? "💰" : (b.categoryIcon ?? "📦"),
			amount: b.amount,
			month: b.month,
			spent,
			percentage: b.amount > 0 ? Math.round((spent / b.amount) * 10000) / 100 : 0,
		};
	});
}

/**
 * 예산 설정 (upsert)
 */
export async function upsertBudget(data: {
	categoryId: string | null;
	amount: number;
	month: string;
}): Promise<{ success: true } | { success: false; error: string }> {
	try {
		const parsed = upsertBudgetSchema.safeParse(data);
		if (!parsed.success) {
			return { success: false, error: firstSchemaError(parsed.error) };
		}
		data = parsed.data;
		const userId = await getAuthUserId();

		if (data.categoryId) {
			await requireOwnedCategory(db, userId, data.categoryId);
		}

		const existing = await db
			.select({ id: budgets.id })
			.from(budgets)
			.where(
				and(
					eq(budgets.userId, userId),
					eq(budgets.month, data.month),
					data.categoryId
						? eq(budgets.categoryId, data.categoryId)
						: isNull(budgets.categoryId),
				),
			)
			.limit(1);

		if (existing.length > 0) {
			await db
				.update(budgets)
				.set({ amount: data.amount })
				.where(eq(budgets.id, existing[0].id));
		} else {
			await db.insert(budgets).values({
				userId,
				categoryId: data.categoryId,
				amount: data.amount,
				month: data.month,
			});
		}

		revalidateBudgetPages(userId);
		return { success: true };
	} catch (e) {
		return { success: false, error: sanitizeActionError(e, "예산 저장에 실패했습니다.", "upsertBudget") };
	}
}

/**
 * 예산 삭제
 */
export async function deleteBudget(
	id: string,
): Promise<{ success: true } | { success: false; error: string }> {
	try {
		const parsedId = uuidSchema.safeParse(id);
		if (!parsedId.success) {
			return { success: false, error: firstSchemaError(parsedId.error) };
		}
		const userId = await getAuthUserId();

		await db
			.delete(budgets)
			.where(and(eq(budgets.id, parsedId.data), eq(budgets.userId, userId)));

		revalidateBudgetPages(userId);
		return { success: true };
	} catch (e) {
		return { success: false, error: sanitizeActionError(e, "예산 삭제에 실패했습니다.", "deleteBudget") };
	}
}
