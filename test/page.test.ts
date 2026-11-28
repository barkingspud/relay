import { describe, expect, it } from "vitest";
import { PAGE_HTML } from "../src/page";

describe("page", () => {
  it("has a script that parses and no third-party scripts", () => {
    const js = PAGE_HTML.split("<script>")[1]!.split("</script>")[0]!;
    expect(() => new Function(js)).not.toThrow();
    expect(PAGE_HTML).not.toMatch(/<script[^>]+src=/);
    expect(js).not.toContain("innerHTML");
  });
});
