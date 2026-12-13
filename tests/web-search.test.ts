import { describe, expect, it } from "vitest";
import { decodeEntities, htmlToText } from "../src/mcp/web-search.js";

// Build entity strings from char codes so this file can never be "decoded" by tooling.
const A = String.fromCharCode(38);
const ent = (name: string) => `${A}${name};`;

describe("decodeEntities", () => {
  it("decodes named and numeric entities", () => {
    expect(decodeEntities(`a ${ent("amp")} b ${ent("lt")}div${ent("gt")} ${ent("quot")}x${ent("quot")}`)).toBe(
      'a & b <div> "x"'
    );
    expect(decodeEntities(`${A}#39;ok${A}#x41;`)).toBe("'okA");
  });

  it("does not double-decode", () => {
    expect(decodeEntities(`${ent("amp")}lt;`)).toBe(`${A}lt;`);
  });

  it("leaves unknown entities untouched", () => {
    expect(decodeEntities(ent("bogus"))).toBe(ent("bogus"));
  });
});

describe("htmlToText", () => {
  it("strips scripts, styles, comments and tags", () => {
    const html =
      "<html><head><style>p{}</style><script>alert(1)</script></head>" +
      `<body><!-- hidden --><p>Hello ${ent("amp")} <b>world</b></p></body></html>`;
    expect(htmlToText(html)).toBe("Hello & world");
  });
});
