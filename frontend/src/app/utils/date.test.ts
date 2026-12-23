import { formatDate } from "./date";

describe("formatDate", () => {
  const iso = "2026-03-15T13:45:00.000Z";

  it.each([
    ["en-US", "Mar 15, 2026"],
    ["es", "15 mar 2026"],
    ["tl", "Mar 15, 2026"],
  ])("formats dates for %s", (locale, expected) => {
    expect(formatDate(iso, locale)).toBe(expected);
  });

  it("returns a fallback for an empty date string", () => {
    expect(formatDate("", "en-US")).toBe("—");
  });

  it("returns a fallback for an invalid date string", () => {
    expect(formatDate("not-a-date", "en-US")).toBe("—");
  });
});
