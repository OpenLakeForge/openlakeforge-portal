// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Services } from "../components/Services";
import { AppShell } from "../components/Shell";
import { loader as homeLoader } from "./home";
import Queries from "./queries";
import { loader as servicesLoader } from "./services";
import { loader as shellLoader } from "./shell";

const file = join(mkdtempSync(join(tmpdir(), "olf-portal-")), "routes.json");
const write = (routes: unknown) => writeFileSync(file, typeof routes === "string" ? routes : JSON.stringify(routes));
const governance = { stage: "shared", name: "governance_service", url: "https://openmetadata.olf.localhost" };
const signOut = { stage: "shared", name: "sign-out", url: "http://oauth2.olf.localhost/oauth2/sign_out" };
const dagster = (stage: string) => ({ stage, name: "orchestration", url: `http://d-${stage}.olf.localhost` });

/** Call a loader the way React Router does and unwrap its data() result. */
const unwrap = <T,>(result: unknown) => {
  const { data, init } = result as { data: T; init: ResponseInit };
  return { data, headers: new Headers(init.headers) };
};
const services = () => unwrap<Awaited<ReturnType<typeof servicesLoader>>["data"]>(servicesLoader());
const shell = () => unwrap<{ signOut?: string }>(shellLoader());

afterEach(() => vi.unstubAllEnvs());

/** The shell around a page at a path, as the router mounts it. */
const renderAt = (path: string, page: React.ReactNode, signOutUrl?: string) => {
  const Stub = createRoutesStub([{
    Component: () => <AppShell signOut={signOutUrl}>{page}</AppShell>,
    children: [{ path: "/services" }, { path: "/monitoring" }, { path: "/queries" }],
  }]);
  return render(<Stub initialEntries={[path]} />);
};

describe("entry points", () => {
  it("redirects / to /services", () => {
    const response = homeLoader() as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/services");
  });

  it("never caches the pages that show the routes", () => {
    vi.stubEnv("OLF_ROUTES_FILE", file);
    write({ "shared/governance_service": governance });
    expect(services().headers.get("Cache-Control")).toBe("no-store");
    expect(shell().headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("loaders", () => {
  it("expose only what the pages render, and re-read the file each time", () => {
    vi.stubEnv("OLF_ROUTES_FILE", file);
    write({ "shared/governance_service": governance, "shared/sign-out": signOut });
    expect(Object.keys(services().data).sort()).toEqual(["problem", "stages"]);
    expect(JSON.stringify(services().data)).not.toContain(file);
    expect(shell().data.signOut).toBe(signOut.url);
    write({ "shared/governance_service": governance, "stage/dev/orchestration": dagster("dev") });
    expect(services().data.stages.map((s) => s.stage)).toEqual(["shared", "dev"]);
    expect(shell().data.signOut).toBeUndefined();
  });

  it("report an unreadable file instead of throwing", () => {
    vi.stubEnv("OLF_ROUTES_FILE", file);
    write("{not json");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { data } = services();
    expect(data.stages).toEqual([]);
    expect(data.problem).toMatch(/Cannot read the routes file/);
  });
});

describe("services page", () => {
  const stagesOf = (routes: Record<string, unknown>) => {
    vi.stubEnv("OLF_ROUTES_FILE", file);
    write(routes);
    return services().data.stages;
  };

  it("groups Shared, then DEV, UAT, PROD, only the stages present", () => {
    const stages = stagesOf({ "shared/governance_service": governance, "p": dagster("prod"), "d": dagster("dev"), "u": dagster("uat") });
    render(<Services stages={stages} />);
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Shared", "DEV", "UAT", "PROD"]);
    const only = stagesOf({ "shared/governance_service": governance, "p": dagster("prod") });
    expect(only.map((s) => s.heading)).toEqual(["Shared", "PROD"]);
  });

  it("lists each service as a link that opens in a new tab, with no hero or counters", () => {
    render(<Services stages={stagesOf({ "shared/governance_service": governance })} />);
    const link = within(screen.getByRole("region", { name: "Shared" })).getByRole("link");
    expect(link).toHaveAttribute("href", governance.url);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAccessibleName(/Governance/);
    expect(screen.queryByText(/\d+\s*(routes|services)/i)).toBeNull();
  });

  it("draws the depth contours as a hidden, decorative svg", () => {
    const { container } = render(<Services stages={[]} />);
    const contours = container.querySelector("svg.contours");
    expect(contours).toHaveAttribute("aria-hidden", "true");
    expect(contours?.querySelectorAll("path").length).toBeGreaterThan(0);
  });

  it("says why there are no services, for a malformed or a missing file", () => {
    render(<Services stages={[]} problem="Cannot read the routes file /x." />);
    expect(screen.getByText("Cannot read the routes file /x.")).toBeInTheDocument();
    render(<Services stages={[]} />);
    expect(screen.getByText(/exposes no user-facing services/)).toBeInTheDocument();
  });
});

/** Answers each capabilities route the shell reads; a route given `null` answers 404, as an API without it would. */
const stubCapabilities = (caps: { files?: unknown; query?: unknown; monitoring?: unknown }) =>
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.includes("file-capabilities") ? caps.files : url.includes("query-capabilities") ? caps.query : url.includes("monitoring-capabilities") ? caps.monitoring : null;
    return body == null ? new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 }) : new Response(JSON.stringify(body));
  }));
const FILES = { stages: [{ stage: "dev", operations: ["list_buckets"] }], max_upload_bytes: 1 };
const QUERY = { query_available: true, stages: [{ stage: "dev", query: { engine: "trino", available: true, export_formats: ["csv"] } }] };
const monitoring = (metrics: "available" | "disabled") => ({
  stages: [{ stage: "dev", operations: ["get_stage_health"], capabilities: [{ name: "dagster", status: "available", reason: "" }, { name: "metrics", status: metrics, reason: "" }] }],
});
const labels = async () => {
  const nav = await screen.findByRole("navigation", { name: "Primary" });
  await new Promise((r) => setTimeout(r, 20));
  return within(nav).getAllByRole("link").map((l) => l.textContent);
};

describe("app shell", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("offers every section on a Full deployment, with the current one marked", async () => {
    stubCapabilities({ files: FILES, query: QUERY, monitoring: monitoring("available") });
    renderAt("/queries", <Queries />);
    const nav = await screen.findByRole("navigation", { name: "Primary" });
    await within(nav).findByRole("link", { name: "Files" });
    await within(nav).findByRole("link", { name: "Monitoring" });
    expect(within(nav).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["Services", "/services"], ["Monitoring", "/monitoring"], ["Queries", "/queries"], ["Files", "/files"],
    ]);
    expect(within(nav).getByRole("link", { name: "Queries" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: "Services" })).not.toHaveAttribute("aria-current");
  });

  it("offers Queries and Files but not Monitoring on Slim, where no metrics backend exists", async () => {
    stubCapabilities({ files: FILES, query: QUERY, monitoring: monitoring("disabled") });
    renderAt("/services", <Services stages={[]} />);
    await screen.findByRole("link", { name: "Files" });
    expect(await labels()).toEqual(["Services", "Queries", "Files"]);
  });

  it("keeps only Services when the API offers nothing else", async () => {
    stubCapabilities({ files: { stages: [], max_upload_bytes: 0 }, query: { query_available: false, stages: [] }, monitoring: { stages: [] } });
    renderAt("/services", <Services stages={[]} />);
    expect(await labels()).toEqual(["Services"]);
  });

  it("keeps only Services when the API cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
    renderAt("/services", <Services stages={[]} />);
    expect(await labels()).toEqual(["Services"]);
  });

  it("marks Services on /services", async () => {
    renderAt("/services", <Services stages={[]} />);
    expect(await screen.findByRole("link", { name: "Services" })).toHaveAttribute("aria-current", "page");
  });

  it("renders the sign-out link only when the server knows one", async () => {
    renderAt("/services", null, signOut.url);
    expect(await screen.findByRole("link", { name: "Sign out" })).toHaveAttribute("href", signOut.url);
  });

  it("has no sign-out link without one", async () => {
    renderAt("/services", null);
    await screen.findByRole("navigation", { name: "Primary" });
    expect(screen.queryByRole("link", { name: "Sign out" })).toBeNull();
  });
});

describe("queries page", () => {
  it("renders inside the shell without needing the API at render time", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<Queries />);
    expect(screen.getByRole("heading", { name: "Queries" })).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});
