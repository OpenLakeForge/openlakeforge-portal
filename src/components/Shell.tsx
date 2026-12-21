import { useEffect, useState, type ReactNode } from "react";
import { NavLink } from "react-router";
import { getFileCapabilities } from "../lib/files-api";
import { getMonitoringCapabilities, monitoringOffered } from "../lib/health-api";
import { getCapabilities as getQueryCapabilities } from "../lib/query-api";

/** The OpenLakeForge mark: navy anvil (light on dark themes), azure ripples. */
function Mark() {
  return (
    <svg viewBox="280 276 730 730" width="2rem" height="2rem" aria-hidden="true">
      <path
        className="mark-anvil"
        d="M340 376H763V400H988C960 440 900 500 790 515C745 525 728 555 728 585C728 630 770 665 800 678L802 700C805 722 812 740 822 752C700 772 540 772 428 755C438 742 443 722 445 700L448 678C490 660 512 625 512 585C512 520 430 470 342 463Z"
      />
      <path fill="#12b4ff" d="M400 724A304 50 0 1 0 850 724L840 738A286 32 0 1 1 410 738Z" />
      <path fill="#12b4ff" d="M302 820A322 82 0 0 0 946 820L928 828A306 62 0 0 1 320 828Z" />
    </svg>
  );
}

export function Header({ signOut }: { signOut?: string }) {
  return (
    <header className="app-bar">
      <Mark />
      <span className="wordmark">Open<span>Lake</span>Forge</span>
      <span className="label pill">Platform</span>
      {signOut && <a className="sign-out label" href={signOut}>Sign out</a>}
    </header>
  );
}

// loading=lazy: otherwise React hoists a <link rel=preload href> per image, and
// the e2e check counts every href on the page as a route.
const items = [
  { to: "/services", label: "Services", icon: "/icons/services.svg" },
  { to: "/monitoring", label: "Monitoring", icon: "/icons/activity.svg" },
  { to: "/queries", label: "Queries", icon: "/icons/search.svg" },
  { to: "/files", label: "Files", icon: "/icons/folder-open.svg" },
];
type Access = { files: boolean; queries: boolean; monitoring: boolean };
const NONE: Access = { files: false, queries: false, monitoring: false };

/** Each section other than Services is offered only when its capabilities call says this deployment and this role
 * can use it: Files needs a stage the person may browse, Queries a stage with a query engine, Monitoring a stage with
 * a metrics backend (Slim has none). Server render and the first paint offer nothing, so a person never sees an item
 * that then disappears; a call that fails offers nothing either, and the page itself says why when opened by URL. */
function useAccess(): Access {
  const [access, setAccess] = useState<Access>(NONE);
  useEffect(() => {
    let live = true;
    const ctl = new AbortController();
    const set = (key: keyof Access) => (on: boolean) => live && setAccess((a) => ({ ...a, [key]: on }));
    getFileCapabilities().then((c) => set("files")(c.stages.length > 0), () => set("files")(false));
    getQueryCapabilities().then((c) => set("queries")(c.stages.some((s) => s.available)), () => set("queries")(false));
    getMonitoringCapabilities(ctl.signal).then((c) => set("monitoring")(monitoringOffered(c)), () => set("monitoring")(false));
    return () => { live = false; ctl.abort(); };
  }, []);
  return access;
}

const offered = (to: string, access: Access) =>
  to === "/files" ? access.files : to === "/queries" ? access.queries : to === "/monitoring" ? access.monitoring : true;

/** The shared layout: top bar, sidebar navigation, and a slot for the page. */
export function AppShell({ signOut, children }: { signOut?: string; children: ReactNode }) {
  const access = useAccess();
  return (
    <div className="app">
      <Header signOut={signOut} />
      <nav className="sidebar" aria-label="Primary">
        {items.filter((i) => offered(i.to, access)).map(({ to, label, icon }) => (
          <NavLink key={to} to={to} className="nav-item">
            <img src={icon} alt="" width="16" height="16" loading="lazy" />
            {label}
          </NavLink>
        ))}
      </nav>
      <main className="main">{children}</main>
    </div>
  );
}
