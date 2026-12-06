/** The "GitHub account" settings entry shows only when the server has linking on (#324). */
import { describe, expect, it } from "vitest";
import { settingsNav } from "../components/SettingsLayout";

const links = (githubLink: boolean) => settingsNav(githubLink).flatMap((s) => s.items.map((i) => i.to));

describe("settingsNav", () => {
  it("hides GitHub account when linking is off, and nothing else", () => {
    expect(links(false)).not.toContain("/settings/github");
    expect(links(false)).toEqual(links(true).filter((to) => to !== "/settings/github"));
  });

  it("shows it when linking is on", () => {
    expect(links(true)).toContain("/settings/github");
  });
});
