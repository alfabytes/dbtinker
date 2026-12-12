import { describe, expect, it } from "vitest";
import { formatDbEngineInfo } from "../db-version";

describe("formatDbEngineInfo", () => {
  it("formats PostgreSQL full version() strings into a compact badge and full tooltip", () => {
    const raw =
      "PostgreSQL 16.4 (Debian 16.4-1.pgdg120+2) on aarch64-unknown-linux-gnu, compiled by gcc 12.2.0";
    expect(formatDbEngineInfo("postgres", raw)).toEqual({
      engineName: "PostgreSQL",
      version: "16.4",
      label: "PostgreSQL 16.4",
      tooltip: raw,
    });
  });

  it("formats MySQL versions with and without distro suffixes", () => {
    expect(formatDbEngineInfo("mysql", "8.4.3")).toEqual({
      engineName: "MySQL",
      version: "8.4.3",
      label: "MySQL 8.4.3",
      tooltip: "MySQL 8.4.3",
    });

    expect(formatDbEngineInfo("mysql", "8.0.39-0ubuntu0.22.04.1")).toEqual({
      engineName: "MySQL",
      version: "8.0.39",
      label: "MySQL 8.0.39",
      tooltip: "MySQL 8.0.39-0ubuntu0.22.04.1",
    });
  });

  it("detects MariaDB from MySQL VERSION() output", () => {
    expect(formatDbEngineInfo("mysql", "11.4.2-MariaDB-ubu2404")).toEqual({
      engineName: "MariaDB",
      version: "11.4.2",
      label: "MariaDB 11.4.2",
      tooltip: "11.4.2-MariaDB-ubu2404",
    });

    expect(
      formatDbEngineInfo("mysql", "5.5.5-10.11.8-MariaDB-1:10.11.8+maria~ubu2204"),
    ).toEqual({
      engineName: "MariaDB",
      version: "10.11.8",
      label: "MariaDB 10.11.8",
      tooltip: "5.5.5-10.11.8-MariaDB-1:10.11.8+maria~ubu2204",
    });
  });

  it("extracts PostgreSQL prerelease version instead of compiler version", () => {
    const raw =
      "PostgreSQL 17beta1 (Debian 17~beta1-1.pgdg120+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14) 12.2.0";
    expect(formatDbEngineInfo("postgres", raw)).toEqual({
      engineName: "PostgreSQL",
      version: "17beta1",
      label: "PostgreSQL 17beta1",
      tooltip: raw,
    });
  });

  it("formats SQLite sqlite_version() strings", () => {
    expect(formatDbEngineInfo("sqlite", "3.46.1")).toEqual({
      engineName: "SQLite",
      version: "3.46.1",
      label: "SQLite 3.46.1",
      tooltip: "SQLite 3.46.1",
    });
  });

  it("formats Redis and Valkey versions cleanly", () => {
    expect(formatDbEngineInfo("redis", "Redis 7.4.1")).toEqual({
      engineName: "Redis",
      version: "7.4.1",
      label: "Redis 7.4.1",
      tooltip: "Redis 7.4.1",
    });
    expect(formatDbEngineInfo("redis", "Valkey 8.0.1")).toEqual({
      engineName: "Valkey",
      version: "8.0.1",
      label: "Valkey 8.0.1",
      tooltip: "Valkey 8.0.1",
    });
  });

  it("falls back cleanly to engine name when serverVersion is missing or blank", () => {
    expect(formatDbEngineInfo("postgres", null)).toEqual({
      engineName: "PostgreSQL",
      version: null,
      label: "PostgreSQL",
      tooltip: "PostgreSQL",
    });
    expect(formatDbEngineInfo("mysql", "   ")).toEqual({
      engineName: "MySQL",
      version: null,
      label: "MySQL",
      tooltip: "MySQL",
    });
    expect(formatDbEngineInfo("sqlite")).toEqual({
      engineName: "SQLite",
      version: null,
      label: "SQLite",
      tooltip: "SQLite",
    });
  });
});
