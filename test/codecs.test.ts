import * as Effect from "effect/Effect";
import { Xml as EncodingXml } from "effect/encoding";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";

import * as Xml from "../src/xml.ts";

const failureText = <A>(result: Result.Result<A, Schema.SchemaError>) => {
  if (Result.isSuccess(result)) throw new Error("Expected XML codec to reject the input");
  return Xml.formatError(result.failure);
};

describe("document codecs", () => {
  it("decodes and emits a compact RSS channel with repeated items", () => {
    const item = Xml.Element(
      "item",
      Xml.Struct({
        title: Xml.Element(Schema.String),
        link: Xml.Element(Schema.String),
      }),
    );

    const rss = Xml.Document(
      Xml.Element(
        "rss",
        Xml.Struct({
          version: Xml.Attribute("version", Schema.Literal("2.0")),
          channel: Xml.Element(
            "channel",
            Xml.Struct({
              title: Xml.Element(Schema.String),
              link: Xml.Element(Schema.String),
              items: Xml.Array(item),
            }),
          ),
        }),
      ),
    );
    const source =
      '<rss version="2.0">' +
      "<channel>" +
      "<title>Example Feed</title>" +
      "<link>https://example.test/</link>" +
      "<item>" +
      "<title>First</title>" +
      "<link>https://example.test/1</link>" +
      "</item>" +
      "<item>" +
      "<title>Second</title>" +
      "<link>https://example.test/2</link>" +
      "</item>" +
      "</channel>" +
      "</rss>";

    const expected = {
      version: "2.0" as const,
      channel: {
        title: "Example Feed",
        link: "https://example.test/",
        items: [
          { title: "First", link: "https://example.test/1" },
          { title: "Second", link: "https://example.test/2" },
        ],
      },
    };

    expect(Schema.decodeSync(rss)(source)).toEqual(expected);
    expect(Schema.encodeSync(rss)(expected)).toBe(source);
  });

  it("supports attributes + text on the same element including empty text", () => {
    const amount = Xml.Document(
      Xml.Element(
        "Amount",
        Xml.Struct({
          currency: Xml.Attribute("Currency", Schema.String),
          value: Xml.Text(Schema.String),
        }),
      ),
    );

    expect(Schema.decodeSync(amount)('<Amount Currency="CHF">12.50</Amount>')).toEqual({
      currency: "CHF",
      value: "12.50",
    });
    expect(Schema.encodeSync(amount)({ currency: "CHF", value: "12.50" })).toBe(
      '<Amount Currency="CHF">12.50</Amount>',
    );

    expect(Schema.decodeSync(amount)('<Amount Currency="CHF"/>')).toEqual({
      currency: "CHF",
      value: "",
    });
    expect(Schema.encodeSync(amount)({ currency: "CHF", value: "" })).toBe(
      '<Amount Currency="CHF"></Amount>',
    );
  });

  it("supports pinned namespace prefixes, root hoisting, and XML declarations", () => {
    const ns = Xml.Namespace("http://example.test/ns", { prefix: "ex" });
    const doc = Xml.Document(
      ns.Element(
        "Msg",
        Xml.Struct({
          ver: ns.Attribute("ver", Schema.String),
          amt: ns.Element("Amt", Schema.Number),
          plain: Xml.Element("Plain", Schema.String),
        }),
      ),
      { declaration: true, namespaces: [ns] },
    );

    const value = { ver: "1", amt: 42, plain: "ok" };
    const xml = Schema.encodeSync(doc)(value);

    expect(xml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<ex:Msg xmlns:ex="http://example.test/ns" ex:ver="1">' +
        "<ex:Amt>42</ex:Amt>" +
        "<Plain>ok</Plain>" +
        "</ex:Msg>",
    );
    expect(Schema.decodeSync(doc)(xml)).toEqual(value);

    // Also accepts any bound prefix for the same URI on decode
    const altPrefix =
      '<p:Msg xmlns:p="http://example.test/ns" p:ver="1"><p:Amt>42</p:Amt><Plain>ok</Plain></p:Msg>';
    expect(Schema.decodeSync(doc)(altPrefix)).toEqual(value);
  });

  it("enforces strict child ordering when ordered: true", () => {
    const ordered = Xml.Document(
      Xml.Element(
        "record",
        Xml.Struct(
          {
            first: Xml.Element(Schema.String),
            middle: Schema.optionalKey(Xml.Element(Schema.String)),
            items: Xml.Array(Xml.Element("item", Schema.String)),
            last: Xml.Element(Schema.String),
          },
          { ordered: true },
        ),
      ),
    );

    expect(
      Schema.decodeSync(ordered)(
        "<record><first>A</first><item>1</item><item>2</item><last>Z</last></record>",
      ),
    ).toEqual({ first: "A", items: ["1", "2"], last: "Z" });

    const outOfOrder = failureText(
      Schema.decodeResult(ordered)("<record><last>Z</last><first>A</first></record>"),
    );
    expect(outOfOrder).toContain("out of order");
    expect(outOfOrder).toContain("first");

    const splitArray = failureText(
      Schema.decodeResult(ordered)(
        "<record><first>A</first><item>1</item><last>Z</last><item>2</item></record>",
      ),
    );
    expect(splitArray).toContain("out of order");
  });

  it("supports root tag unions and attribute-discriminated content unions", () => {
    const ping = Xml.Element(
      "Ping",
      Xml.Struct({
        kind: Xml.Attribute(Schema.Literal("ping")),
      }),
    );
    const pong = Xml.Element(
      "Pong",
      Xml.Struct({
        kind: Xml.Attribute(Schema.Literal("pong")),
      }),
    );
    const rootUnion = Xml.Document(Xml.Union([ping, pong]));

    expect(Schema.decodeSync(rootUnion)('<Pong kind="pong"/>')).toEqual({ kind: "pong" });
    expect(Schema.encodeSync(rootUnion)({ kind: "ping" })).toBe('<Ping kind="ping"></Ping>');

    const req = Xml.Document(
      Xml.Element(
        "Request",
        Xml.Union([
          Xml.Struct({
            type: Xml.Attribute("Type", Schema.Literal("Pay")),
            amount: Xml.Element("Amount", Schema.Number),
          }),
          Xml.Struct({
            type: Xml.Attribute("Type", Schema.Literal("Cancel")),
            ref: Xml.Element("Ref", Schema.String),
          }),
        ]),
      ),
    );

    expect(Schema.decodeSync(req)('<Request Type="Cancel"><Ref>abc</Ref></Request>')).toEqual({
      type: "Cancel",
      ref: "abc",
    });
    expect(Schema.encodeSync(req)({ type: "Pay", amount: 10 })).toBe(
      '<Request Type="Pay"><Amount>10</Amount></Request>',
    );
  });

  it("supports DocumentBytes, hex/base64 binary fields, Nil, and streaming Xml.elements", () => {
    const doc = Xml.DocumentBytes(
      Xml.Element(
        "Envelope",
        Xml.Struct({
          mac: Xml.Element("Mac", Schema.Uint8ArrayFromHex),
          sig: Xml.Element("Sig", Schema.Uint8ArrayFromBase64),
          opt: Xml.Nil(Xml.Element("Opt", Schema.String)),
        }),
      ),
    );

    const value = {
      mac: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      sig: new Uint8Array([1, 2, 3]),
      opt: null,
    };
    const bytes = Schema.encodeSync(doc)(value);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Schema.decodeSync(doc)(bytes)).toEqual(value);

    // Direct streaming interop with effect/encoding Xml.elements
    const itemCodec = Xml.Element("item", Schema.String);
    const streamed = Effect.runSync(
      Stream.make("<feed><item>A</item><item>B</item></feed>").pipe(
        Stream.pipeThroughChannel(EncodingXml.decodeString({ namespaces: "strict" })),
        Stream.pipeThroughChannel(EncodingXml.elements(["feed", "item"])),
        Stream.mapEffect((el) => Schema.decodeEffect(itemCodec)(el)),
        Stream.runCollect,
      ),
    );
    expect(streamed).toEqual(["A", "B"]);
  });

  it("rejects duplicate known children and reports excess children with line/column", () => {
    const codec = Xml.Document(
      Xml.Element("record", Xml.Struct({ title: Xml.Element(Schema.String) })),
    );

    expect(
      failureText(Schema.decodeResult(codec)("<record><title>A</title><title>B</title></record>")),
    ).toContain("title");

    const excess = failureText(
      Schema.decodeResult(codec)(
        "<record>\n  <title>A</title>\n  <unknown>B</unknown>\n</record>",
        {
          onExcessProperty: "error",
        },
      ),
    );
    expect(excess).toContain("unknown");
    expect(excess).toContain("line 3, column 3");
  });

  it("preserves mixed text and element children through a union", () => {
    const text = Xml.Text(Schema.String).pipe(
      Schema.decodeTo(
        Schema.Struct({ kind: Schema.Literal("text"), value: Schema.String }),
        SchemaTransformation.transform({
          decode: (value) => ({ kind: "text" as const, value }),
          encode: (value) => value.value,
        }),
      ),
    );
    const strong = Xml.Element("strong", Schema.String).pipe(
      Schema.decodeTo(
        Schema.Struct({ kind: Schema.Literal("strong"), value: Schema.String }),
        SchemaTransformation.transform({
          decode: (value) => ({ kind: "strong" as const, value }),
          encode: (value) => value.value,
        }),
      ),
    );

    const codec = Xml.Document(Xml.Element("p", Xml.Array(Xml.Union([text, strong]))));
    const value = [
      { kind: "text" as const, value: "A " },
      { kind: "strong" as const, value: "bold" },
      { kind: "text" as const, value: " end" },
    ];
    const source = "<p>A <strong>bold</strong> end</p>";

    expect(Schema.decodeSync(codec)(source)).toEqual(value);
    expect(Schema.encodeSync(codec)(value)).toBe(source);
  });

  it("isolates field names when one nameless suspended codec is shared", () => {
    let forced = 0;
    const shared = Xml.suspend(() => {
      forced++;
      return Xml.Element(Schema.String);
    });

    const codec = Xml.Document(Xml.Element("record", Xml.Struct({ left: shared, right: shared })));

    expect(forced).toBe(0);
    expect(Schema.decodeSync(codec)("<record><left>A</left><right>B</right></record>")).toEqual({
      left: "A",
      right: "B",
    });
    expect(Schema.encodeSync(codec)({ left: "A", right: "B" })).toBe(
      "<record><left>A</left><right>B</right></record>",
    );
    expect(forced).toBe(1);
  });

  it("enforces review regression invariants", () => {
    // 1. Nil checks expanded XSI name, not lexical "xsi" prefix
    const xsi = Xml.Namespace("http://www.w3.org/2001/XMLSchema-instance", { prefix: "ctrl" });
    const other = Xml.Namespace("http://example.test/other", { prefix: "xsi" });
    const nilWithXsi = Xml.Document(
      Xml.Nil(Xml.Element("r", Xml.Struct({ control: xsi.Attribute("nil", Schema.String) }))),
    );
    expect(Result.isFailure(Schema.encodeResult(nilWithXsi)({ control: "true" }))).toBe(true);
    const nilWithOther = Xml.Document(
      Xml.Nil(Xml.Element("r", Xml.Struct({ control: other.Attribute("nil", Schema.String) }))),
    );
    const otherXml = Schema.encodeSync(nilWithOther)({ control: "true" });
    expect(Schema.decodeSync(nilWithOther)(otherXml)).toEqual({ control: "true" });

    // 2. Standalone Element encoding resolves namespaces and avoids attribute collisions
    const unprefixedNs = Xml.Namespace("http://example.test/ns");
    const standalone = unprefixedNs.Element(
      "r",
      Xml.Struct({
        nsAttr: unprefixedNs.Attribute("id", Schema.String),
        plainAttr: Xml.Attribute("id", Schema.String),
      }),
    );
    const encodedStandalone = Schema.encodeSync(standalone)({ nsAttr: "1", plainAttr: "2" });
    expect(Schema.decodeSync(standalone)(encodedStandalone)).toEqual({
      nsAttr: "1",
      plainAttr: "2",
    });

    // 3. Empty Struct respects onExcessProperty: "error" in content unions
    const emptyUnion = Xml.Document(
      Xml.Element(
        "r",
        Xml.Union([Xml.Struct({}), Xml.Struct({ a: Xml.Element("a", Schema.String) })]),
      ),
    );
    expect(Schema.decodeSync(emptyUnion)("<r><a>v</a></r>", { onExcessProperty: "error" })).toEqual(
      { a: "v" },
    );

    // 4. Reject invalid NCName and unqualified xmlns attribute names
    expect(() => Xml.Element("p:r", Schema.String)).toThrow();
    expect(() => Xml.Attribute("xmlns", Schema.String)).toThrow();
    expect(() => Xml.Struct({ xmlns: Xml.Attribute(Schema.String) })).toThrow();

    // 5. Invalid parser limits fail as schema issues rather than defects
    const badLimit = Xml.Document(Xml.Element("r", Schema.String), { maxDepth: 0 });
    expect(Result.isFailure(Schema.decodeResult(badLimit)("<r>x</r>"))).toBe(true);

    // 6. Optional empty text is rejected on encode
    const optText = Xml.Document(
      Xml.Element("r", Xml.Struct({ text: Xml.Text(Schema.String).pipe(Schema.optionalKey) })),
    );
    expect(Result.isFailure(Schema.encodeResult(optText)({ text: "" }))).toBe(true);

    // 7. Sound toEncoded projections for Union, Array, and Tuple
    const elA = Xml.Element("a", Schema.String);
    const elB = Xml.Element("b", Schema.String);
    expect(
      Result.isFailure(Schema.decodeUnknownResult(Schema.toEncoded(Xml.Union([elA, elB])))("x")),
    ).toBe(true);
    expect(
      Result.isFailure(Schema.decodeUnknownResult(Schema.toEncoded(Xml.Array(elA)))(["x"])),
    ).toBe(true);
    expect(
      Result.isFailure(Schema.decodeUnknownResult(Schema.toEncoded(Xml.Tuple([elA])))([])),
    ).toBe(true);

    // 8. Branch-local provenance in content unions under errors: "all"
    const strictVal = Schema.String.check(Schema.isPattern(/^ok$/u));
    const branchUnion = Xml.Document(
      Xml.Element(
        "r",
        Xml.Union([
          Xml.Struct({ v: Xml.Element("A", strictVal) }),
          Xml.Struct({ v: Xml.Element("B", strictVal) }),
        ]),
      ),
    );
    const branchErr = failureText(
      Schema.decodeResult(branchUnion)("<r>\n  <A>bad</A>\n  <B>bad</B>\n</r>", {
        errors: "all",
      }),
    );
    expect(branchErr).toContain("line 2, column 3");
    expect(branchErr).toContain("line 3, column 3");
  });
});
