import { Injectable } from "@nestjs/common";
import { Prisma, Shift, type Worker } from "@prisma/client";

import { PrismaService } from "../prisma/prisma.service";
import { getNextPage, queryParameters } from "../shared/pagination";
import { Filters, Page, PaginatedData } from "../shared/shared.types";
import { BonusShiftDTO } from "../shifts/shifts.schemas";
import { CreateWorker } from "./workers.schemas";

@Injectable()
export class WorkersService {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: CreateWorker): Promise<Worker> {
    return await this.prisma.worker.create({ data });
  }

  async getById(id: number): Promise<Worker | null> {
    return await this.prisma.worker.findUnique({ where: { id } });
  }

  async get(parameters: { page: Page }): Promise<PaginatedData<Worker>> {
    const { page } = parameters;
    const databaseQueryParameters = queryParameters({ page });

    const workers = await this.prisma.worker.findMany({
      ...databaseQueryParameters,
      orderBy: { id: "asc" },
    });

    const nextPage = await getNextPage({
      currentPage: page,
      collection: this.prisma.worker,
    });

    return { data: workers, nextPage };
  }

  async getClaims(parameters: { id: number; page: Page }): Promise<PaginatedData<Shift>> {
    const { page } = parameters;

    const { where, ...queryParams } = queryParameters({ page });

    const claims = await this.prisma.shift.findMany({
      ...queryParams,
      where: { ...where, workerId: parameters.id },
      orderBy: { id: "asc" },
    });

    const nextPage = await getNextPage({
      currentPage: page,
      collection: this.prisma.shift,
    });

    return { data: claims, nextPage };
  }

  /**
   * Retrieves shifts with streak bonus for a given worker.
   * 
   * A worker gets a bonus on shifts at a workplace for week N+1 if they have
   * booked >= 2 shifts at that workplace during week N (current week):
   * - 2 shifts = 2% bonus
   * - 3+ shifts = 3% bonus
   * 
   * Returns available (unclaimed, not cancelled) shifts in week N+1 at workplaces
   * where the worker qualifies for a bonus.
   */
  async getBonusShifts(parameters: {
    workerId: number;
    page: Page;
    filters: Filters;
  }): Promise<PaginatedData<BonusShiftDTO>> {
    const { workerId, page, filters } = parameters;

    // Get current date to determine current week boundaries
    const now = new Date();
    const currentWeekStart = this.getStartOfWeek(now);
    const currentWeekEnd = this.getEndOfWeek(now);
    const nextWeekStart = this.getStartOfNextWeek(now);
    const nextWeekEnd = this.getEndOfNextWeek(now);

    // Find all shifts booked by this worker in the current week (not cancelled)
    const currentWeekClaims = await this.prisma.shift.findMany({
      where: {
        workerId: workerId,
        cancelledAt: null,
        startAt: {
          gte: currentWeekStart,
          lt: currentWeekEnd,
        },
      },
      select: {
        workplaceId: true,
      },
    });

    // Count shifts per workplace for the current week
    const shiftCountByWorkplace = new Map<number, number>();
    for (const claim of currentWeekClaims) {
      const count = shiftCountByWorkplace.get(claim.workplaceId) || 0;
      shiftCountByWorkplace.set(claim.workplaceId, count + 1);
    }

    // Determine which workplaces qualify for bonus (>= 2 shifts)
    const workplacesWithBonus = new Map<number, number>();
    for (const [workplaceId, count] of shiftCountByWorkplace) {
      if (count >= 3) {
        workplacesWithBonus.set(workplaceId, 0.03); // 3% bonus
      } else if (count >= 2) {
        workplacesWithBonus.set(workplaceId, 0.02); // 2% bonus
      }
    }

    // If no workplaces qualify for bonus, return empty result
    if (workplacesWithBonus.size === 0) {
      return { data: [], nextPage: undefined };
    }

    const workplaceIds = Array.from(workplacesWithBonus.keys());

    // Build where filter for next week's available shifts at qualifying workplaces
    const whereFilter: Prisma.ShiftWhereInput = {
      workerId: null, // Only unclaimed shifts
      cancelledAt: null, // Not cancelled
      workplaceId: { in: workplaceIds },
      startAt: {
        gte: nextWeekStart,
        lt: nextWeekEnd,
      },
    };

    // Apply additional filters
    if (filters.jobType) {
      whereFilter.jobType = filters.jobType;
    }
    if (filters.location) {
      whereFilter.workplace = { location: filters.location };
    }

    const databaseQueryParameters = queryParameters({ page, whereFilter });

    const shifts = await this.prisma.shift.findMany({
      ...databaseQueryParameters,
      orderBy: { id: "asc" },
    });

    // Map shifts to BonusShiftDTO with streakBonusPercent
    const bonusShifts: BonusShiftDTO[] = shifts.map((shift) => ({
      id: shift.id,
      createdAt: shift.createdAt.toISOString(),
      startAt: shift.startAt.toISOString(),
      endAt: shift.endAt.toISOString(),
      jobType: shift.jobType,
      workplaceId: shift.workplaceId,
      workerId: shift.workerId,
      cancelledAt: shift.cancelledAt?.toISOString() ?? null,
      streakBonusPercent: workplacesWithBonus.get(shift.workplaceId)!,
    }));

    // Determine next page
    const nextPage = await getNextPage({
      currentPage: page,
      collection: this.prisma.shift,
      whereFilter,
    });

    return { data: bonusShifts, nextPage };
  }

  /**
   * Gets the start of the week (Monday 00:00:00 UTC) for a given date
   */
  private getStartOfWeek(date: Date): Date {
    const d = new Date(date);
    const day = d.getUTCDay();
    // Adjust so Monday is day 0 (getUTCDay returns 0 for Sunday)
    const diff = day === 0 ? -6 : 1 - day;
    d.setUTCDate(d.getUTCDate() + diff);
    d.setUTCHours(0, 0, 0, 0);
    return d;
  }

  /**
   * Gets the end of the week (Sunday 23:59:59.999 UTC, exclusive: next Monday 00:00:00)
   */
  private getEndOfWeek(date: Date): Date {
    const start = this.getStartOfWeek(date);
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 7);
    return end;
  }

  /**
   * Gets the start of next week (Monday 00:00:00 UTC)
   */
  private getStartOfNextWeek(date: Date): Date {
    const start = this.getStartOfWeek(date);
    const nextWeek = new Date(start);
    nextWeek.setUTCDate(nextWeek.getUTCDate() + 7);
    return nextWeek;
  }

  /**
   * Gets the end of next week (exclusive: Monday after next week 00:00:00 UTC)
   */
  private getEndOfNextWeek(date: Date): Date {
    const start = this.getStartOfNextWeek(date);
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 7);
    return end;
  }
}
