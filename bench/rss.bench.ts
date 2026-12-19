import { Effect, Schema, Stream } from "effect";
import { Xml as EncodingXml } from "effect/encoding";
import { describe, expect, test } from "vitest";

import * as Xml from "../src/xml.ts";

const Rss = Xml.Document(
  Xml.Element(
    "rss",
    Xml.Struct({
      version: Xml.Attribute(Schema.String),
      channel: Xml.Element(
        Xml.Struct({
          title: Xml.Element(Schema.String),
          items: Xml.Array(
            Xml.Element(
              "item",
              Xml.Struct({
                title: Xml.Element(Schema.String),
                link: Xml.Element(Schema.String),
                description: Xml.Element(Schema.String),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
);

const source = `<rss version="2.0"><channel><title>News &amp; updates</title>${Array.from(
  { length: 10000 },
  (_, index) =>
    "<item>" +
    `<title>Item ${index}</title>` +
    `<link>https://example.test/${index}?a=1&amp;b=2</link>` +
    "<description><![CDATA[Text with <markup> & symbols]]></description>" +
    "</item>",
).join("")}</channel></rss>`;

const decodeRss = Schema.decodeSync(Rss);
const encodeRss = Schema.encodeSync(Rss);

const feed = decodeRss(source);

expect(feed.channel.title).toBe("News & updates");
expect(feed.channel.items).toHaveLength(10000);
expect(decodeRss(encodeRss(feed))).toEqual(feed);

const runOptions = {
  iterations: 6,
  time: 0,
  warmupIterations: 1,
  warmupTime: 0,
};

describe("public RSS codecs with 10,000 items", () => {
  test("effect/encoding Xml raw elements", async ({ bench }) => {
    let count = 0;

    await bench("effect/encoding elements", () => {
      const items = Effect.runSync(
        Stream.make(source).pipe(
          Stream.pipeThroughChannel(EncodingXml.decodeString({ namespaces: "strict" })),
          Stream.pipeThroughChannel(EncodingXml.elements(["rss", "channel", "item"])),
          Stream.runCollect,
        ),
      );
      count = items.length;
    }).run(runOptions);

    expect(count).toBe(10000);
  });

  test("typed decode and encode", async ({ bench }) => {
    let result = "";

    await bench("roundtrip", () => {
      result = encodeRss(decodeRss(source));
    }).run(runOptions);

    expect(decodeRss(result)).toEqual(feed);
  });
});
