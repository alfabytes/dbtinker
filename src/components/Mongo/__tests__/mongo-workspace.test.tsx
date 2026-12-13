import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ipc, type ActiveConnection } from "../../../lib/ipc";
import { parseConnectionUri } from "../../../lib/uri-parser";
import { formatDbEngineInfo } from "../../../lib/db-version";
import { useConnectionsStore } from "../../../state/connections";
import { useWorkspaceStore } from "../../../state/workspace";
import {
  collectMongoColumns,
  formatBsonValuePreview,
  parseMongoDocumentJson,
} from "../mongo-helpers";
import { MongoSidebar } from "../MongoSidebar";
import { MongoCollectionTab } from "../MongoCollectionTab";
import { MongoConsoleTab } from "../MongoConsoleTab";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mongoConn: ActiveConnection = {
  connectionId: "mongo-conn-1",
  profileId: "mongo-prof-1",
  name: "Local Mongo",
  engine: "mongo",
  readOnly: false,
  database: "shop",
  serverVersion: "MongoDB 7.0.12",
};

describe("MongoDB helpers and URI parsing", () => {
  it("parses mongodb:// and mongodb+srv:// URIs", () => {
    expect(
      parseConnectionUri("mongodb://admin:secret@localhost:27017/shop"),
    ).toEqual({
      engine: "mongo",
      host: "localhost",
      port: 27017,
      username: "admin",
      password: "secret",
      database: "shop",
      sslMode: "disable",
    });

    const srv = parseConnectionUri(
      "mongodb+srv://user:pass@cluster0.example.mongodb.net/prod?retryWrites=true",
    );
    expect(srv).toMatchObject({
      engine: "mongo",
      host: "mongodb+srv://user:pass@cluster0.example.mongodb.net/prod?retryWrites=true",
      port: 27017,
      database: "prod",
      sslMode: "require",
    });

    expect(formatDbEngineInfo("mongo", "MongoDB 7.0.12").label).toBe(
      "MongoDB 7.0.12",
    );
  });

  it("formats Extended JSON values and infers table columns with _id first", () => {
    const doc1 = parseMongoDocumentJson(
      JSON.stringify({
        name: "Widget",
        _id: { $oid: "507f1f77bcf86cd799439011" },
        price: 19.99,
      }),
    );
    const doc2 = parseMongoDocumentJson(
      JSON.stringify({
        _id: { $oid: "507f1f77bcf86cd799439012" },
        tags: ["a", "b"],
      }),
    );

    expect(doc1.idDisplay).toBe('ObjectId("507f1f77bcf86cd799439011")');
    expect(formatBsonValuePreview(doc2.parsed.tags)).toBe("[2 items]");
    expect(collectMongoColumns([doc1, doc2])).toEqual([
      "_id",
      "name",
      "price",
      "tags",
    ]);
  });
});

describe("MongoSidebar, MongoCollectionTab, and MongoConsoleTab", () => {
  it("lists collections in MongoSidebar and opens a collection tab on click", async () => {
    vi.spyOn(ipc, "mongoListCollections").mockResolvedValue([
      { name: "orders", collectionType: "collection", documentCount: 42 },
      { name: "users", collectionType: "collection", documentCount: 15 },
    ]);
    useWorkspaceStore.setState({
      tabs: {},
      layout: { type: "pane", id: "main", tabIds: [], activeTabId: null },
      activePaneId: "main",
      activeTabId: null,
    });

    render(
      <MongoSidebar
        connection={mongoConn}
        databases={["shop", "admin"]}
        onSwitchDatabase={vi.fn()}
      />,
    );

    await screen.findByText("orders");
    expect(screen.getByText("users")).toBeTruthy();

    fireEvent.click(screen.getByText("users"));
    const tabs = Object.values(useWorkspaceStore.getState().tabs);
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({
      type: "mongo_collection",
      collection: "users",
    });
  });

  it("queries documents, switches to Table & Indexes views, and inserts a document", async () => {
    useConnectionsStore.setState({
      openConnections: { [mongoConn.connectionId]: mongoConn },
    });
    vi.spyOn(ipc, "mongoFindDocuments").mockResolvedValue({
      totalCount: 1,
      elapsedMs: 5,
      documents: [
        JSON.stringify(
          {
            _id: { $oid: "507f1f77bcf86cd799439011" },
            email: "alice@example.com",
          },
          null,
          2,
        ),
      ],
    });
    vi.spyOn(ipc, "mongoListIndexes").mockResolvedValue([
      { name: "_id_", keysJson: '{"_id":1}', unique: true, sparse: false },
    ]);
    const insertSpy = vi
      .spyOn(ipc, "mongoInsertDocument")
      .mockResolvedValue('{"$oid":"507f1f77bcf86cd799439099"}');

    render(
      <MongoCollectionTab
        tab={{
          id: "mongo-col-1",
          type: "mongo_collection",
          title: "users",
          profileId: mongoConn.profileId,
          connectionId: mongoConn.connectionId,
          collection: "users",
          database: "shop",
        }}
      />,
    );

    await screen.findByText(/alice@example\.com/);

    // Switch to Table view
    fireEvent.click(screen.getByRole("button", { name: /^Table$/i }));
    await screen.findByText("email");

    // Switch to Indexes view
    fireEvent.click(screen.getByRole("button", { name: /^Indexes$/i }));
    await screen.findByText("_id_");

    // Insert a document
    fireEvent.click(screen.getByRole("button", { name: /Insert Document/i }));
    const editor = await screen.findByLabelText(/Document JSON/i);
    fireEvent.change(editor, { target: { value: '{"email": "bob@example.com"}' } });
    fireEvent.click(screen.getByRole("button", { name: /^Insert$/i }));

    await waitFor(() => {
      expect(insertSpy).toHaveBeenCalledWith(
        mongoConn.connectionId,
        "users",
        '{"email": "bob@example.com"}',
      );
    });
  });

  it("executes MongoDB database commands in MongoConsoleTab", async () => {
    vi.spyOn(ipc, "mongoRunCommand").mockResolvedValue({
      outputJson: '{\n  "ok": 1\n}',
      elapsedMs: 3,
    });

    render(
      <MongoConsoleTab
        tab={{
          id: "mongo-con-1",
          type: "mongo_console",
          title: "MongoDB Console",
          profileId: mongoConn.profileId,
          connectionId: mongoConn.connectionId,
          commandJson: '{"ping": 1}',
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Run Command/i }));
    await screen.findByText(/"ok": 1/);
  });
});
