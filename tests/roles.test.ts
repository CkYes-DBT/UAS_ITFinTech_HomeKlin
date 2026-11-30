import { describe, expect, it } from "vitest";
import {
  publicPageRedirect,
  appRoles,
  isAllowed,
  rolesFor,
  roleHome,
  safeNextPath,
  stripLocale,
} from "@/lib/auth/roles";

// Who may open which page (T5). Public pages stay open to everyone; each protected section belongs to
// one role. These rules drive the proxy's sign-in redirect and the server-side role check.
describe("roles", () => {
  it("has the five roles from the spec (owner added 2026-11-03)", () => {
    expect(appRoles).toEqual(["customer", "cleaner", "agency", "admin", "owner"]);
  });

  it("sends each role to its own home after signing in", () => {
    expect(roleHome).toEqual({
      customer: "/home",
      cleaner: "/cleaner",
      agency: "/agency",
      admin: "/admin/monitor",
      owner: "/owner",
    });
  });
});

describe("stripLocale", () => {
  it("removes a language prefix and leaves other paths alone", () => {
    expect(stripLocale("/en/orders")).toBe("/orders");
    expect(stripLocale("/en")).toBe("/");
    expect(stripLocale("/id/agency/schedule")).toBe("/agency/schedule");
    expect(stripLocale("/orders")).toBe("/orders");
    expect(stripLocale("/")).toBe("/");
    expect(stripLocale("/english")).toBe("/english");
  });
});

describe("rolesFor", () => {
  it("leaves the landing page, the app home, services, help and sign-in public", () => {
    for (const path of ["/", "/home", "/services", "/support", "/login", "/signup"]) {
      expect(rolesFor(path)).toBeNull();
    }
  });

  // 2026-11-20 (the user): ordering needs a customer account.
  it("keeps ordering (step 2 and its old address) for customers", () => {
    for (const path of ["/pesan", "/pesan?layanan=regular", "/book"]) {
      expect(rolesFor(path.split("?")[0])).toEqual(["customer"]);
    }
  });

  // The customer's account page is gone (the nav's account menu replaced it); next.config.ts redirects
  // the old address, so it must not send a visitor to sign in first.
  it("leaves the retired /account address public, because it only redirects", () => {
    expect(rolesFor("/account")).toBeNull();
  });

  it("gives each protected section to one role, including its sub-pages", () => {
    expect(rolesFor("/orders")).toEqual(["customer"]);
    expect(rolesFor("/cleaner")).toEqual(["cleaner"]);
    expect(rolesFor("/cleaner/account")).toEqual(["cleaner"]);
    expect(rolesFor("/cleaner/jobs/HK-1042")).toEqual(["cleaner"]);
    expect(rolesFor("/agency")).toEqual(["agency"]);
    expect(rolesFor("/agency/schedule")).toEqual(["agency"]);
    expect(rolesFor("/admin")).toEqual(["admin"]);
    expect(rolesFor("/admin/monitor")).toEqual(["admin"]);
  });

  it("matches whole path segments only", () => {
    expect(rolesFor("/agencies")).toBeNull();
    expect(rolesFor("/administrator")).toBeNull();
    expect(rolesFor("/ordersx")).toBeNull();
  });

  it("ignores a trailing slash", () => {
    expect(rolesFor("/agency/")).toEqual(["agency"]);
  });
});

describe("publicPageRedirect", () => {
  it("sends staff from the public pages to their own home and leaves customers there", () => {
    expect(publicPageRedirect("customer")).toBeNull();
    expect(publicPageRedirect("admin")).toBe("/admin/monitor");
    expect(publicPageRedirect("agency")).toBe("/agency");
    expect(publicPageRedirect("cleaner")).toBe("/cleaner");
    expect(publicPageRedirect("owner")).toBe("/owner");
  });
});

describe("isAllowed", () => {
  it("lets everyone open public pages", () => {
    for (const role of appRoles) expect(isAllowed(role, "/services")).toBe(true);
  });

  it("lets only the owning role open a protected section", () => {
    expect(isAllowed("customer", "/orders")).toBe(true);
    expect(isAllowed("cleaner", "/orders")).toBe(false);
    expect(isAllowed("agency", "/agency/cleaners")).toBe(true);
    expect(isAllowed("customer", "/admin")).toBe(false);
    expect(isAllowed("agency", "/admin")).toBe(false);
    expect(isAllowed("admin", "/agency")).toBe(false);
  });
});

describe("safeNextPath", () => {
  it("returns an internal page the role may open", () => {
    expect(safeNextPath("/orders", "customer")).toBe("/orders");
    expect(safeNextPath("/agency/schedule", "agency")).toBe("/agency/schedule");
    expect(safeNextPath("/services", "cleaner")).toBe("/services");
  });

  it("keeps a query string on an allowed page", () => {
    expect(safeNextPath("/services?area=jakarta-selatan", "customer")).toBe("/services?area=jakarta-selatan");
  });

  it("falls back to the role's home for a page that role may not open", () => {
    expect(safeNextPath("/admin", "customer")).toBe("/home");
    expect(safeNextPath("/orders", "agency")).toBe("/agency");
  });

  it("refuses anything that could leave the site (open redirect)", () => {
    for (const next of [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "javascript:alert(1)",
      "evil.example",
      "/%2F%2Fevil.example",
      " /orders",
      // Paths that only turn into //evil.example after parsing: dot segments ("." and "..", also
      // percent-encoded) and a language prefix that is stripped off (found in the T5 security review).
      "/.//evil.example",
      "/x/..//evil.example",
      "/%2e//evil.example",
      "/%2e%2e//evil.example",
      "/en//evil.example",
      "/id//evil.example",
      "/en//evil.example/",
      "/en/..//evil.example",
      "/en///evil.example",
    ]) {
      expect(safeNextPath(next, "customer")).toBe("/home");
    }
  });

  it("only ever returns an address on this site", () => {
    const site = "https://homeklin.example";
    for (const next of ["/orders", "/en/services?area=x", "/./orders", "/a/../services", "/en//evil.example"]) {
      expect(new URL(safeNextPath(next, "customer"), site).origin).toBe(site);
    }
  });

  it("falls back to the role's home when there is no next page", () => {
    expect(safeNextPath(undefined, "admin")).toBe("/admin/monitor");
    expect(safeNextPath(null, "cleaner")).toBe("/cleaner");
    expect(safeNextPath("", "customer")).toBe("/home");
    expect(safeNextPath(42, "customer")).toBe("/home");
  });

  it("drops a language prefix, since the redirect adds the right one", () => {
    expect(safeNextPath("/en/orders", "customer")).toBe("/orders");
  });

  it("does not send a signed-in user back to the sign-in pages", () => {
    expect(safeNextPath("/login", "customer")).toBe("/home");
    expect(safeNextPath("/signup", "customer")).toBe("/home");
  });
});
