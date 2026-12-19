import { Controller, Get, HttpStatus } from "@nestjs/common";
import type { NoteSchema, PriceAlertSchema, WatchlistItemSchema } from "@investai/contracts";
import type { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { DEMO_USER_ID } from "../demo-user";
import { AgentService } from "../agent/agent.service";
import { ApiException } from "../common/api-exception";

type WatchlistItemDto = z.infer<typeof WatchlistItemSchema>;
type NoteDto = z.infer<typeof NoteSchema>;
type PriceAlertDto = z.infer<typeof PriceAlertSchema>;

/**
 * Plain REST lists for data created through the assistant (task 4):
 * lets a reviewer see the results of agent actions in the UI outside chat.
 */
@Controller()
export class UserListsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentService: AgentService,
  ) {}

  private requireDb(): void {
    if (!this.prisma.databaseConfigured) {
      throw new ApiException(
        "DB_NOT_CONFIGURED",
        "Списки недоступны: база данных не настроена на сервере.",
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  @Get("watchlist")
  async watchlist(): Promise<{ items: WatchlistItemDto[] }> {
    this.requireDb();
    await this.agentService.expireStale();
    const rows = await this.prisma.watchlistItem.findMany({
      where: { userId: DEMO_USER_ID },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return {
      items: rows.map((r) => ({
        id: r.id,
        ticker: r.ticker,
        name: r.name,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  @Get("notes")
  async notes(): Promise<{ items: NoteDto[] }> {
    this.requireDb();
    const rows = await this.prisma.note.findMany({
      where: { userId: DEMO_USER_ID },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return {
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  @Get("alerts")
  async alerts(): Promise<{ items: PriceAlertDto[] }> {
    this.requireDb();
    const rows = await this.prisma.priceAlert.findMany({
      where: { userId: DEMO_USER_ID },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return {
      items: rows.map((r) => ({
        id: r.id,
        ticker: r.ticker,
        name: r.name,
        direction: r.direction === "above" ? ("above" as const) : ("below" as const),
        price: { amountMinor: r.priceMinor, currency: r.currency },
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }
}
