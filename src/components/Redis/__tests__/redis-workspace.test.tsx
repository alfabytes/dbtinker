import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ipc, type ActiveConnection } from "../../../lib/ipc";
import { useConnectionsStore } from "../../../state/connections";
import { useWorkspaceStore } from "../../../state/workspace";
import { buildRedisKeyTree, formatTtl } from "../redis-tree";
import { RedisSidebar } from "../RedisSidebar";
import { RedisKeyTab } from "../RedisKeyTab";
import { RedisConsoleTab } from "../RedisConsoleTab";
import { RedisInfoTab } from "../RedisInfoTab";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const redisConn: ActiveConnection = {
  connectionId: "redis-conn-1",
  profileId: "redis-prof-1",
  name: "Local Redis",
  engine: "redis",
  readOnly: false,
  database: "db0",
  serverVersion: "Redis 7.4.1",
};

describe("Redis helpers", () => {
  it("groups keys into ':' namespace folders sorted alphabetically before leaf keys", () => {
    const tree = buildRedisKeyTree([
      { key: "user:2:name", keyType: "string", ttlSeconds: -1 },
      { key: "user:1:name", keyType: "string", ttlSeconds: 120 },
      { key: "config", keyType: "hash", ttlSeconds: -1 },
      { key: "cache:home", keyType: "string", ttlSeconds: 60 },
    ]);

    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual([
      "folder:cache",
      "folder:user",
      "key:config",
    ]);
    const userFolder = tree[1];
    expect(userFolder?.kind).toBe("folder");
    if (userFolder?.kind === "folder") {
      expect(userFolder.keyCount).toBe(2);
      expect(userFolder.children.map((c) => c.name)).toEqual(["1", "2"]);
    }
  });

  it("formats TTL values cleanly", () => {
    expect(formatTtl(-1)).toBe("No expiry");
    expect(formatTtl(-2)).toBe("Expired");
    expect(formatTtl(45)).toBe("45s");
    expect(formatTtl(312)).toBe("5m 12s");
    expect(formatTtl(7260)).toBe("2h 1m");
  });
});

describe("RedisSidebar, RedisKeyTab, and RedisConsoleTab", () => {
  it("scans keys, toggles tree/flat view, and opens a key tab on click", async () => {
    vi.spyOn(ipc, "redisScanKeys").mockResolvedValue({
      cursor: 0,
      totalDbSize: 3,
      keys: [
        { key: "user:10", keyType: "hash", ttlSeconds: -1 },
        { key: "session:abc", keyType: "string", ttlSeconds: 90 },
        { key: "user:2", keyType: "hash", ttlSeconds: -1 },
      ],
    });
    useWorkspaceStore.setState({
      tabs: {},
      layout: { type: "pane", id: "main", tabIds: [], activeTabId: null },
      activePaneId: "main",
      activeTabId: null,
    });

    render(
      <RedisSidebar
        connection={redisConn}
        databases={["db0", "db1"]}
        onSwitchDatabase={vi.fn()}
      />,
    );

    await screen.findByText("user");
    expect(screen.getByText("session")).toBeTruthy();

    // After min-spin settles, refresh icon must stop spinning
    const refreshIcon = screen
      .getByRole("button", { name: "Refresh keys" })
      .querySelector("svg");
    await waitFor(
      () => {
        expect(refreshIcon?.getAttribute("class") ?? "").not.toContain(
          "animate-refresh-spin",
        );
      },
      { timeout: 1500 },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Switch to flat key list" }),
    );
    const flatItems = screen
      .getAllByRole("button")
      .map((btn) => btn.textContent ?? "")
      .filter(
        (text) =>
          text.includes("session:abc") ||
          text.includes("user:2") ||
          text.includes("user:10"),
      );
    expect(flatItems).toEqual(["STRsession:abc", "HASHuser:2", "HASHuser:10"]);

    fireEvent.click(screen.getByText("user:2"));
    const tabs = Object.values(useWorkspaceStore.getState().tabs);
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({
      type: "redis_key",
      key: "user:2",
    });
  });

  it("renders JSON string key in pretty mode and saves edits", async () => {
    useConnectionsStore.setState({
      openConnections: { [redisConn.connectionId]: redisConn },
    });
    vi.spyOn(ipc, "redisGetKey").mockResolvedValue({
      key: "user:profile",
      keyType: "string",
      ttlSeconds: 300,
      memoryBytes: 128,
      value: {
        kind: "string",
        value: '{"name":"Alice"}',
        isBinary: false,
        byteLen: 16,
        truncated: false,
      },
    });
    const setSpy = vi.spyOn(ipc, "redisSetKey").mockResolvedValue();

    render(
      <RedisKeyTab
        tab={{
          id: "tab-1",
          type: "redis_key",
          title: "user:profile",
          profileId: redisConn.profileId,
          connectionId: redisConn.connectionId,
          key: "user:profile",
          database: "db0",
        }}
      />,
    );

    const textarea = (await screen.findByLabelText(
      "Redis string value",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toContain('"name": "Alice"');
    });

    fireEvent.change(textarea, { target: { value: '{"name":"Bob"}' } });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));

    await waitFor(() => {
      expect(setSpy).toHaveBeenCalledWith(redisConn.connectionId, {
        op: "set_string",
        key: "user:profile",
        value: '{"name":"Bob"}',
        ttlSeconds: null,
      });
    });
  });

  it("executes commands in RedisConsoleTab and renders RESP output", async () => {
    useConnectionsStore.setState({
      openConnections: { [redisConn.connectionId]: redisConn },
    });
    vi.spyOn(ipc, "redisExecuteCommand").mockResolvedValue({
      totalElapsedMs: 2,
      results: [
        { command: "PING", output: "PONG", isError: false, elapsedMs: 2 },
      ],
    });

    render(
      <RedisConsoleTab
        tab={{
          id: "console-1",
          type: "redis_console",
          title: "Redis Console",
          profileId: redisConn.profileId,
          connectionId: redisConn.connectionId,
          commandText: "PING",
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    await screen.findByText("PONG");
    expect(screen.getByText("> PING")).toBeTruthy();
  });

  it("renders readable connection timeout errors inside RedisConsoleTab", async () => {
    useConnectionsStore.setState({
      openConnections: { [redisConn.connectionId]: redisConn },
    });
    vi.spyOn(ipc, "redisExecuteCommand").mockRejectedValue({
      kind: "connection",
      data: "Redis: request timed out after 10s (connection lost)",
    });

    render(
      <RedisConsoleTab
        tab={{
          id: "console-2",
          type: "redis_console",
          title: "Redis Console",
          profileId: redisConn.profileId,
          connectionId: redisConn.connectionId,
          commandText: "PING",
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Run/i }));
    await screen.findByText(
      "Redis: request timed out after 10s (connection lost)",
    );
  });

  it("auto-selects Decoded view for binary MessagePack keys and toggles to Hex", async () => {
    useConnectionsStore.setState({
      openConnections: { [redisConn.connectionId]: redisConn },
    });
    vi.spyOn(ipc, "redisGetKey").mockResolvedValue({
      key: "skypiea:ads:homepage:top",
      keyType: "string",
      ttlSeconds: 12600,
      memoryBytes: 520,
      value: {
        kind: "string",
        value: "f46691de0014",
        isBinary: true,
        byteLen: 434,
        truncated: false,
        decodedFormat: "MessagePack (+2B header)",
        decodedValue: '[\n  {\n    "ID": 128,\n    "Title": "Banner"\n  }\n]',
      },
    });

    render(
      <RedisKeyTab
        tab={{
          id: "tab-bin",
          type: "redis_key",
          title: "skypiea:ads:homepage:top",
          profileId: redisConn.profileId,
          connectionId: redisConn.connectionId,
          key: "skypiea:ads:homepage:top",
          database: "db0",
        }}
      />,
    );

    const textarea = (await screen.findByLabelText(
      "Redis string value",
    )) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toContain('"Title": "Banner"');
    });
    expect(
      screen.getByRole("button", {
        name: /Decoded \(MessagePack \(\+2B header\)\)/i,
      }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Hex$/i }));
    expect(textarea.value).toBe("f46691de0014");
  });

  it("supports folder right-click bulk delete by prefix in RedisSidebar", async () => {
    vi.spyOn(ipc, "redisScanKeys").mockResolvedValue({
      cursor: 0,
      totalDbSize: 2,
      keys: [
        { key: "cache:home", keyType: "string", ttlSeconds: 60 },
        { key: "cache:feed", keyType: "string", ttlSeconds: 60 },
      ],
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const deletePrefixSpy = vi
      .spyOn(ipc, "redisDeletePrefix")
      .mockResolvedValue(2);

    render(
      <RedisSidebar
        connection={redisConn}
        databases={["db0"]}
        onSwitchDatabase={vi.fn()}
      />,
    );

    const folderBtn = await screen.findByText("cache");
    fireEvent.contextMenu(folderBtn);
    const deleteItem = await screen.findByRole("menuitem", {
      name: /Delete folder keys/i,
    });
    fireEvent.click(deleteItem);

    await waitFor(() => {
      expect(deletePrefixSpy).toHaveBeenCalledWith(
        redisConn.connectionId,
        "cache:",
      );
    });
  });

  it("renders RedisInfoTab metrics and lets the user switch databases from keyspace", async () => {
    useConnectionsStore.setState({
      openConnections: { [redisConn.connectionId]: redisConn },
    });
    vi.spyOn(ipc, "redisGetInfo").mockResolvedValue({
      version: "Redis 7.0.6",
      mode: "standalone",
      os: "Linux 6.1 x86_64",
      uptimeSeconds: 90000,
      connectedClients: 12,
      usedMemoryHuman: "14.2M",
      usedMemoryPeakHuman: "20.1M",
      maxmemoryHuman: "0B",
      memFragmentationRatio: 1.15,
      instantaneousOpsPerSec: 450,
      totalCommandsProcessed: 120000,
      keyspaceHits: 950,
      keyspaceMisses: 50,
      keyspace: [
        { db: "db0", keys: 52, expires: 10, avgTtlMs: 3600000 },
        { db: "db1", keys: 8, expires: 0, avgTtlMs: 0 },
      ],
    });
    const onSwitch = vi.fn();

    render(
      <RedisInfoTab
        tab={{
          id: "info-1",
          type: "redis_info",
          title: "Server Info",
          profileId: redisConn.profileId,
          connectionId: redisConn.connectionId,
        }}
        onSwitchDatabase={onSwitch}
      />,
    );

    await screen.findByText("14.2M");
    expect(screen.getByText("95.0%")).toBeTruthy();
    expect(screen.getByText("db1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Switch$/i }));
    expect(onSwitch).toHaveBeenCalledWith(redisConn.connectionId, "db1");
  });
});
