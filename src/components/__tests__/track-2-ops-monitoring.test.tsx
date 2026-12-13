import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  formatStorageBytes,
  parseMysqlProcessRows,
  parsePostgresProcessRows,
  parseRedisClientList,
  parseStorageRows,
} from "../../lib/server-monitor";
import {
  compileAggregationPipeline,
  MongoAggregationBuilder,
} from "../Mongo/MongoAggregationBuilder";
import { RedisPubSubTab } from "../Redis/RedisPubSubTab";
import { ipc } from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";

describe("Track 2 — Server Monitor, Redis Pub/Sub & Mongo Aggregation Builder", () => {
  it("parses Postgres, MySQL, Redis process lists and storage sizes", () => {
    const pg = parsePostgresProcessRows([
      [
        { kind: "text", value: { value: "421", truncated: false, byteLen: 3 } },
        { kind: "text", value: { value: "postgres", truncated: false, byteLen: 8 } },
        { kind: "text", value: { value: "app", truncated: false, byteLen: 3 } },
        { kind: "text", value: { value: "active", truncated: false, byteLen: 6 } },
        { kind: "float", value: 3.4 },
        { kind: "text", value: { value: "SELECT * FROM orders", truncated: false, byteLen: 20 } },
      ],
    ]);
    expect(pg).toHaveLength(1);
    expect(pg[0]!.pid).toBe("421");
    expect(pg[0]!.durationSec).toBe(3.4);
    expect(pg[0]!.canKill).toBe(true);

    const mysql = parseMysqlProcessRows(
      ["Id", "User", "Host", "db", "Command", "Time", "State", "Info"],
      [
        [
          { kind: "int", value: "99" },
          { kind: "text", value: { value: "root", truncated: false, byteLen: 4 } },
          { kind: "text", value: { value: "localhost", truncated: false, byteLen: 9 } },
          { kind: "text", value: { value: "shop", truncated: false, byteLen: 4 } },
          { kind: "text", value: { value: "Query", truncated: false, byteLen: 5 } },
          { kind: "int", value: "12" },
          { kind: "text", value: { value: "Sending data", truncated: false, byteLen: 12 } },
          { kind: "text", value: { value: "SELECT count(*) FROM items", truncated: false, byteLen: 26 } },
        ],
      ],
    );
    expect(mysql[0]!.pid).toBe("99");
    expect(mysql[0]!.state).toBe("Sending data");

    const redisClients = parseRedisClientList(
      "id=7 addr=127.0.0.1:51234 fd=8 user=default db=0 age=42 flags=N cmd=get\n",
    );
    expect(redisClients).toHaveLength(1);
    expect(redisClients[0]!.pid).toBe("7");
    expect(redisClients[0]!.database).toBe("db0");

    const storage = parseStorageRows([
      [
        { kind: "text", value: { value: "public", truncated: false, byteLen: 6 } },
        { kind: "text", value: { value: "events", truncated: false, byteLen: 6 } },
        { kind: "int", value: "2097152" },
        { kind: "int", value: "1572864" },
        { kind: "int", value: "524288" },
        { kind: "int", value: "15000" },
      ],
    ]);
    expect(formatStorageBytes(storage[0]!.totalBytes)).toBe("2.00 MB");
    expect(storage[0]!.estimatedRows).toBe(15000);
  });

  it("compiles MongoDB aggregation stages, respects enabled/upToIndex, and executes via IPC", async () => {
    const pipeline = compileAggregationPipeline(
      [
        { id: "1", operator: "$match", bodyJson: '{"active": true}', enabled: true },
        { id: "2", operator: "$skip", bodyJson: "10", enabled: false },
        { id: "3", operator: "$limit", bodyJson: "5", enabled: true },
      ],
      undefined,
    );
    expect(pipeline).toEqual([{ $match: { active: true } }, { $limit: 5 }]);

    const preview = compileAggregationPipeline(
      [
        { id: "1", operator: "$match", bodyJson: '{"active": true}', enabled: true },
        { id: "2", operator: "$limit", bodyJson: "5", enabled: true },
      ],
      0,
    );
    expect(preview).toEqual([{ $match: { active: true } }]);

    const runSpy = vi.spyOn(ipc, "mongoRunCommand").mockResolvedValue({
      outputJson: JSON.stringify({
        cursor: { firstBatch: [{ _id: "cat1", count: 42 }] },
      }),
      elapsedMs: 9,
    });

    render(<MongoAggregationBuilder connectionId="m1" collection="orders" />);
    fireEvent.click(screen.getByRole("button", { name: /Run Pipeline/i }));

    await waitFor(() => {
      expect(screen.getByText(/"cat1"/)).toBeTruthy();
    });
    expect(runSpy).toHaveBeenCalledWith(
      "m1",
      expect.stringContaining('"aggregate":"orders"'),
    );
    runSpy.mockRestore();
  });

  it("subscribes and publishes messages in RedisPubSubTab", async () => {
    useConnectionsStore.setState({
      openConnections: {
        r1: {
          connectionId: "r1",
          profileId: "rp1",
          name: "Local Redis",
          engine: "redis",
          readOnly: false,
        },
      },
    });
    const listenSpy = vi
      .spyOn(ipc, "onRedisPubSubMessage")
      .mockResolvedValue(() => {});
    const startSpy = vi.spyOn(ipc, "redisPubsubStart").mockResolvedValue();
    const stopSpy = vi.spyOn(ipc, "redisPubsubStop").mockResolvedValue();
    const pubSpy = vi.spyOn(ipc, "redisPublish").mockResolvedValue(2);

    render(
      <RedisPubSubTab
        tab={{
          id: "ps-1",
          type: "redis_pubsub",
          title: "Pub/Sub",
          profileId: "rp1",
          connectionId: "r1",
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Subscribe/i }));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith("r1", "pubsub:ps-1", ["*"], true);
    });

    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(pubSpy).toHaveBeenCalledWith("r1", "notifications", '{"event": "ping"}');
    });

    listenSpy.mockRestore();
    startSpy.mockRestore();
    stopSpy.mockRestore();
    pubSpy.mockRestore();
  });
});
