// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryWorkspace } from "./Queries";

type Reply = { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>;
type Handler = (url: URL, init: RequestInit) => Reply;

const caps = {
  query_available: true,
  stages: [
    { stage: "dev", query: { engine: "trino", available: true, export_formats: ["csv", "json"] } },
    { stage: "uat", query: { engine: "trino", available: true, export_formats: ["csv"] } },
    { stage: "prod", query: { engine: "trino", available: false, export_formats: [] } },
  ],
};
const done = (over = {}) => ({
  id: "q1", status: "succeeded", columns: [{ name: "channel", type: "varchar" }, { name: "note", type: "varchar" }],
  rows: [["direct", null], ["<img src=x onerror=alert(1)>", "ok"]], truncated: false, row_count: 2, elapsed_ms: 800, ...over,
});

/** Stub fetch per test: handlers by "METHOD /path"; every call is recorded. */
function api(handlers: Record<string, Handler | Reply>) {
  const calls: { method: string; url: URL; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, "http://portal.test");
    const method = init.method ?? "GET";
    calls.push({ method, url, init });
    const h = handlers[`${method} ${url.pathname}`];
    if (!h) return new Response(JSON.stringify({ detail: "no handler" }), { status: 404 });
    const r = await (typeof h === "function" ? h(url, init) : h);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }));
  return calls;
}
const base = {
  "GET /api/v1/query-capabilities": { body: caps },
  "GET /api/v1/stages/dev/schemas": { body: { schemas: ["bronze", "silver"], next_cursor: null } },
  "GET /api/v1/stages/dev/schemas/bronze/tables": { body: { tables: [{ name: "orders", type: "table" }], next_cursor: null } },
};

const ready = async () => { render(<QueryWorkspace />); await screen.findByRole("combobox", { name: /stage/i }); };
const editorView = async () => {
  const dom = await waitFor(() => { const e = document.querySelector<HTMLElement>(".cm-editor"); if (!e) throw new Error("no editor"); return e; });
  return EditorView.findFromDOM(dom)!;
};
async function type(sql: string) {
  const view = await editorView();
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: sql } });
  await waitFor(() => expect(screen.getByRole("button", { name: /run/i })).toBeEnabled()); // React saw the change
}
async function choose(schema: string) {
  const select = screen.getByRole("combobox", { name: /schema/i });
  await waitFor(() => expect(within(select).getAllByRole("option").length).toBeGreaterThan(1)); // the schemas have loaded
  await userEvent.selectOptions(select, schema);
}
const run = () => userEvent.click(screen.getByRole("button", { name: /run/i }));

beforeEach(() => {
  // jsdom has no layout, which CodeMirror's measuring expects.
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
afterEach(() => vi.unstubAllGlobals());

describe("capabilities", () => {
  it.each([[{ status: 404 }], [{ body: { query_available: false, stages: [] } }]])("shows the unavailable state, with no editor", async (reply) => {
    api({ "GET /api/v1/query-capabilities": reply });
    render(<QueryWorkspace />);
    expect(await screen.findByText(/does not provide the query workspace/)).toBeInTheDocument();
    expect(document.querySelector(".cm-editor")).toBeNull();
    expect(screen.queryByRole("button", { name: /run/i })).toBeNull();
  });

  it("treats a network failure as unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    render(<QueryWorkspace />);
    expect(await screen.findByText("The Platform API cannot be reached.")).toBeInTheDocument();
  });

  it("says when the session expired", async () => {
    api({ "GET /api/v1/query-capabilities": { status: 401 } });
    render(<QueryWorkspace />);
    expect(await screen.findByText(/session has expired/)).toBeInTheDocument();
  });

  it("offers only the stages reported available", async () => {
    api(base);
    await ready();
    const options = within(screen.getByRole("combobox", { name: /stage/i })).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["DEV", "UAT"]);
  });
});

describe("explorer", () => {
  it("lists schemas, then the tables of an expanded schema", async () => {
    api(base);
    await ready();
    await userEvent.click(await screen.findByRole("button", { name: /bronze/ }));
    expect(await screen.findByText("orders")).toBeInTheDocument();
  });

  it("searches schemas through the API", async () => {
    const calls = api({
      ...base,
      "GET /api/v1/stages/dev/schemas": (url) => ({ body: { schemas: url.searchParams.get("q") ? ["silver"] : ["bronze", "silver"], next_cursor: null } }),
    });
    await ready();
    await screen.findByRole("button", { name: /bronze/ });
    await userEvent.type(screen.getByRole("searchbox"), "sil");
    await waitFor(() => expect(screen.queryByRole("button", { name: /bronze/ })).toBeNull());
    expect(calls.some((c) => c.url.searchParams.get("q") === "sil")).toBe(true);
  });

  it("shows denied apart from empty", async () => {
    api({ ...base, "GET /api/v1/stages/dev/schemas": { status: 403, body: { detail: "no grant" } } });
    await ready();
    expect(await screen.findByText(/do not have access to these schemas/)).toBeInTheDocument();
  });

  it("shows unavailable, and an empty list as not visible rather than absent", async () => {
    api({ ...base, "GET /api/v1/stages/dev/schemas": { status: 502 } });
    await ready();
    expect(await screen.findByText(/schemas cannot be listed right now/)).toBeInTheDocument();
    vi.unstubAllGlobals();
    api({ ...base, "GET /api/v1/stages/dev/schemas": { body: { schemas: [], next_cursor: null } } });
    document.body.innerHTML = "";
    await ready();
    expect(await screen.findByText("No schemas visible to you.")).toBeInTheDocument();
  });

  it("filters the explorer by schema", async () => {
    api(base);
    await ready();
    await screen.findByRole("button", { name: /bronze/ });
    await choose("bronze");
    expect(screen.queryByRole("button", { name: /silver/ })).toBeNull();
  });
});

describe("default schema", () => {
  const bodyOf = (calls: ReturnType<typeof api>) =>
    JSON.parse(calls.find((c) => c.method === "POST")!.init.body as string);
  const post = { "POST /api/v1/stages/dev/queries": { body: done() } };

  it("sends the chosen schema with the query", async () => {
    const calls = api({ ...base, ...post });
    await ready();
    await choose("bronze");
    await type("select * from orders");
    await run();
    await screen.findByText("COMPLETED", { exact: false });
    expect(bodyOf(calls)).toEqual({ sql: "select * from orders", schema: "bronze" });
    expect(screen.getByText(/DEV · bronze/)).toBeInTheDocument();
  });

  it("sends no schema for All schemas", async () => {
    const calls = api({ ...base, ...post });
    await ready();
    await type("select 1");
    await run();
    await screen.findByText("COMPLETED", { exact: false });
    expect(bodyOf(calls)).toEqual({ sql: "select 1" });
  });

  it("says which context applies to unqualified tables", async () => {
    api(base);
    await ready();
    expect(screen.getByText("Qualify tables as schema.table")).toBeInTheDocument();
    await choose("silver");
    expect(screen.getByText("Unqualified tables resolve in silver")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: /schema/i })).toHaveAccessibleDescription("Unqualified tables resolve in silver");
    await choose("");
    expect(screen.getByText("Qualify tables as schema.table")).toBeInTheDocument();
  });

  it("keeps the result after a schema change, marks it, and does not re-run", async () => {
    const calls = api({ ...base, ...post });
    await ready();
    await choose("bronze");
    await type("select 1");
    await run();
    await screen.findByRole("table");
    await choose("silver");
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByText(/ran with default schema bronze; the selection has changed/)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("running", () => {
  it("renders results as text, with NULL distinct from a value", async () => {
    const calls = api({ ...base, "POST /api/v1/stages/dev/queries": { body: done() } });
    await ready();
    await type("select channel from t");
    await run();
    const table = await screen.findByRole("table");
    expect(within(table).getByText("NULL")).toBeInTheDocument();
    expect(within(table).getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(table.querySelector("img")).toBeNull();
    expect(within(table).getByRole("columnheader", { name: /channel/ })).toHaveTextContent("channel / varchar");
    expect(screen.getByText(/2 ROWS/)).toBeInTheDocument();
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.init.headers).toEqual({ "Content-Type": "application/json" });
    expect(post.init.credentials).toBe("same-origin");
    expect(screen.getByRole("link", { name: /download/i })).toHaveAttribute("href", "/api/v1/stages/dev/queries/q1/export?format=csv");
  });

  it("points Download at the chosen format and flags truncation", async () => {
    api({ ...base, "POST /api/v1/stages/dev/queries": { body: done({ truncated: true }) } });
    await ready();
    await type("select 1");
    await run();
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: /export format/i }), "json");
    expect(screen.getByRole("link", { name: /download/i })).toHaveAttribute("href", expect.stringContaining("format=json"));
    expect(screen.getByText(/Truncated/)).toBeInTheDocument();
  });

  it("pages with the cursor", async () => {
    const calls = api({
      ...base,
      "POST /api/v1/stages/dev/queries": { body: done({ rows: [["a", "x"]], next_cursor: "c2" }) },
      "GET /api/v1/stages/dev/queries/q1": { body: done({ rows: [["b", "y"]], next_cursor: null }) },
    });
    await ready();
    await type("select 1");
    await run();
    await userEvent.click(await screen.findByRole("button", { name: /load more rows/i }));
    await screen.findByText("b");
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(calls.at(-1)!.url.searchParams.get("cursor")).toBe("c2");
  });

  it("passes next_cursor on the poll and appends rows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const calls = api({
        ...base,
        "POST /api/v1/stages/dev/queries": { body: done({ status: "running", rows: [["a", "x"]], row_count: 1, next_cursor: "c2" }) },
        "GET /api/v1/stages/dev/queries/q1": { body: done({ rows: [["b", "y"]], row_count: 1, next_cursor: null }) },
      });
      await ready();
      await type("select 1");
      await run();
      await screen.findByText("b", {}, { timeout: 4000 });
      expect(screen.getByText("a")).toBeInTheDocument();
      expect(screen.getByText(/2 ROWS/)).toBeInTheDocument();
      expect(calls.filter((c) => c.method === "GET" && c.url.pathname.endsWith("/q1")).map((c) => c.url.searchParams.get("cursor"))).toEqual(["c2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the rows when a later page is empty", async () => {
    api({
      ...base,
      "POST /api/v1/stages/dev/queries": { body: done({ rows: [["a", "x"]], row_count: 1, next_cursor: "c2" }) },
      "GET /api/v1/stages/dev/queries/q1": { body: done({ rows: [], columns: [], row_count: 0, elapsed_ms: 0, next_cursor: null }) },
    });
    await ready();
    await type("select 1");
    await run();
    await userEvent.click(await screen.findByRole("button", { name: /load more rows/i }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /load more rows/i })).toBeNull());
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /channel/ })).toBeInTheDocument();
  });

  it("refuses a duplicate submit, including from the keyboard", async () => {
    let release!: (r: { body: unknown }) => void;
    const calls = api({ ...base, "POST /api/v1/stages/dev/queries": new Promise((r) => { release = r; }) });
    await ready();
    await type("select 1");
    const content = document.querySelector<HTMLElement>(".cm-content")!;
    fireEvent.keyDown(content, { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true });
    fireEvent.keyDown(content, { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true });
    expect(await screen.findByRole("button", { name: /cancel/i })).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    release({ body: done() });
    await screen.findByRole("table");
    expect(screen.getByRole("button", { name: /run/i })).toBeEnabled();
  });

  it("offers no more rows once a query with rows is cancelled", async () => {
    api({
      ...base,
      "POST /api/v1/stages/dev/queries": { body: done({ id: "q9", status: "running", rows: [["a", "x"]], row_count: 1, next_cursor: "c2" }) },
      "DELETE /api/v1/stages/dev/queries/q9": { body: done({ id: "q9", status: "cancelled", rows: [], next_cursor: null }) },
    });
    await ready();
    await type("select 1");
    await run();
    expect(await screen.findByRole("button", { name: /load more rows/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(await screen.findByText(/CANCELLED/)).toBeInTheDocument();
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /load more rows/i })).toBeNull();
  });

  it("cancels a running query", async () => {
    const calls = api({
      ...base,
      "POST /api/v1/stages/dev/queries": { body: { id: "q9", status: "running", columns: [], rows: [], truncated: false, row_count: 0, elapsed_ms: 0, next_cursor: "c1" } },
      "DELETE /api/v1/stages/dev/queries/q9": { body: { id: "q9", status: "cancelled", columns: [], rows: [], truncated: false, row_count: 0, elapsed_ms: 5, next_cursor: null } },
    });
    await ready();
    await type("select 1");
    await run();
    const cancel = await screen.findByRole("button", { name: /cancel/i });
    const more = () => screen.queryByRole("button", { name: /load more rows/i });
    await waitFor(() => expect(screen.getByText(/0 ms/)).toBeInTheDocument()); // the first response is shown
    expect(more()).toBeNull();
    await userEvent.click(cancel);
    expect(await screen.findByText(/CANCELLED/)).toBeInTheDocument();
    expect(more()).toBeNull();
    expect(calls.some((c) => c.method === "DELETE" && c.url.pathname.endsWith("/q9"))).toBe(true);
    expect(screen.getByRole("button", { name: /run/i })).toBeEnabled();
  });

  it.each([
    [401, {}, /session has expired/],
    [403, { detail: "denied by polaris" }, /^denied by polaris$/],
    [400, { detail: "line 1:8: Column 'x' cannot be resolved" }, /^line 1:8: Column 'x' cannot be resolved$/],
    [403, { detail: "only read queries (SELECT, WITH, VALUES, TABLE) are offered in the portal yet; writes and other statements are not" }, /writes and other statements are not/],
    [503, { detail: "no signing key" }, /unavailable\. no signing key/],
    [504, {}, /timed out/],
  ])("maps a %i to a clear message", async (status, body, message) => {
    api({ ...base, "POST /api/v1/stages/dev/queries": { status, body } });
    await ready();
    await type("select 1");
    await run();
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByText(/FAILED/)).toBeInTheDocument();
  });

  it("drops the result on a stage switch and does not re-run", async () => {
    const calls = api({
      ...base,
      "GET /api/v1/stages/uat/schemas": { body: { schemas: ["gold"], next_cursor: null } },
      "POST /api/v1/stages/dev/queries": { body: done() },
    });
    await ready();
    await type("select 1");
    await run();
    await screen.findByRole("table");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /stage/i }), "uat");
    expect(screen.queryByRole("table")).toBeNull();
    expect(await screen.findByRole("button", { name: /gold/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /bronze/ })).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("on DuckDB", () => {
  const duck = {
    ...base,
    "GET /api/v1/query-capabilities": {
      body: { query_available: true, stages: caps.stages.map((s) => ({ ...s, query: { ...s.query, engine: "duckdb" } })) },
    },
    "GET /api/v1/stages/uat/schemas": { body: { schemas: ["gold"], next_cursor: null } },
    "POST /api/v1/stages/dev/queries/pod": { status: 202, body: { state: "starting" } },
    "POST /api/v1/stages/dev/queries": { body: done() },
  };
  const podsOf = (calls: ReturnType<typeof api>) => calls.filter((c) => c.url.pathname.endsWith("/queries/pod")).map((c) => c.url.pathname);

  it("shows the DuckDB badge and never Trino", async () => {
    api(duck);
    await ready();
    expect(screen.getByText("DuckDB")).toBeInTheDocument();
    expect(document.querySelector(".q-engine img")).toHaveAttribute("src", "/logos/duckdb.svg");
    expect(document.body.textContent).not.toMatch(/trino/i);
  });

  it("shows no badge while the engine is not known", async () => {
    api({ "GET /api/v1/query-capabilities": new Promise(() => {}) });
    render(<QueryWorkspace />);
    expect(screen.getByText("Checking the query engine…")).toBeInTheDocument();
    expect(document.querySelector(".q-engine")).toBeNull();
  });

  it("opens the pod when SQL is first written, not on a visit, and again on a stage change", async () => {
    const calls = api(duck);
    await ready();
    await choose("bronze"); // looking around
    expect(podsOf(calls)).toEqual([]);
    await type("s");
    await type("select 1");
    expect(podsOf(calls)).toEqual(["/api/v1/stages/dev/queries/pod"]); // the SQL stays on a stage change
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /stage/i }), "uat");
    expect(podsOf(calls)).toEqual(["/api/v1/stages/dev/queries/pod", "/api/v1/stages/uat/queries/pod"]);
  });

  it("opens no pod on Trino", async () => {
    const calls = api(base);
    await ready();
    await type("select 1");
    expect(screen.getByText("Trino")).toBeInTheDocument();
    expect(podsOf(calls)).toEqual([]);
  });

  it("shows nothing when opening the pod fails", async () => {
    const calls = api({ ...duck, "POST /api/v1/stages/dev/queries/pod": { status: 503, body: { detail: "no pod" } } });
    await ready();
    await type("select 1");
    expect(podsOf(calls)).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the busy sentence alone", async () => {
    api({ ...duck, "POST /api/v1/stages/dev/queries": { status: 409, body: { detail: "a query is still running; cancel it or wait" } } });
    await ready();
    await type("select 1");
    await run();
    expect((await screen.findByRole("alert")).textContent).toBe("a query is still running; cancel it or wait");
  });

  it("sends no schema and asks for lake.schema.table", async () => {
    const calls = api(duck);
    await ready();
    expect(screen.getByText("Qualify tables as lake.<schema>.<table>")).toBeInTheDocument();
    await choose("bronze");
    expect(screen.getByText("Qualify tables as lake.bronze.<table>")).toBeInTheDocument();
    await type("select 1");
    await run();
    await screen.findByRole("table");
    const post = calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/queries"))!;
    expect(JSON.parse(post.init.body as string)).toEqual({ sql: "select 1" });
    await choose("silver");
    expect(screen.queryByText(/ran with/)).toBeNull();
  });
});

describe("editor actions", () => {
  it("copies the SQL and confirms it", async () => {
    api(base);
    const user = userEvent.setup();
    await ready();
    await type("select 1");
    await user.click(screen.getByRole("button", { name: "Copy SQL" }));
    expect(await screen.findByText("SQL copied")).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe("select 1");
  });

  it("formats only on an explicit click", async () => {
    api(base);
    await ready();
    await type("select a,b from t where x=1");
    expect((await editorView()).state.doc.toString()).toBe("select a,b from t where x=1");
    await userEvent.click(screen.getByRole("button", { name: "Format" }));
    // Format imports sql-formatter on demand; the release image runs these tests under arm64
    // emulation, where that first import alone outlasts waitFor's 1 s default.
    await waitFor(async () => expect((await editorView()).state.doc.toString()).toContain("\n"), {
      timeout: 15_000,
    });
  });
});
