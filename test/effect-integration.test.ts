import { it as effectIt } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { Xml as EncodingXml } from "effect/encoding";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { describe, expect, it } from "vitest";

import * as Xml from "../src/xml.ts";

class CounterService extends Context.Service<CounterService, { uses: number }>()(
  "effect-xml/test/counter-service",
) {}

const makeElement = (name: string, text: string): EncodingXml.Element => ({
  name,
  namespace: "",
  localName: name,
  namespaces: {
    declarations: Object.create(null) as Record<string, string>,
    parent: undefined,
  },
  attributes: Object.create(null) as Record<string, string>,
  children: [text],
});

describe("Effect execution", () => {
  effectIt.effect(
    "runs field checks, transforms, and services exactly once",
    Effect.fn("test/field-effects")(function* () {
      let decodes = 0;
      let encodes = 0;

      const scalar = Schema.String.pipe(
        Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transformEffect({
            decode: (value) =>
              Effect.map(CounterService, (service) => {
                service.uses++;
                decodes++;
                return value;
              }),
            encode: (value) =>
              Effect.map(CounterService, (service) => {
                service.uses++;
                encodes++;
                return value;
              }),
          }),
        ),
      );

      const codec = Xml.Document(
        Xml.Element("record", Xml.Struct({ title: Xml.suspend(() => Xml.Element(scalar)) })),
      );

      const service = { uses: 0 };
      const decoded = yield* Schema.decodeEffect(codec)("<record><title>A</title></record>").pipe(
        Effect.provideService(CounterService, service),
      );
      expect(decoded).toEqual({ title: "A" });
      expect({ decodes, encodes, uses: service.uses }).toEqual({ decodes: 1, encodes: 0, uses: 1 });

      const encoded = yield* Schema.encodeEffect(codec)({ title: "A" }).pipe(
        Effect.provideService(CounterService, service),
      );
      expect(encoded).toBe("<record><title>A</title></record>");
      expect({ decodes, encodes, uses: service.uses }).toEqual({ decodes: 1, encodes: 1, uses: 2 });
    }),
  );

  it("preserves optionalKey and withDecodingDefaultKey", () => {
    const defaultNode = makeElement("title", "default");
    const codec = Xml.Document(
      Xml.Element(
        "record",
        Xml.Struct({
          note: Xml.Element(Schema.String).pipe(Schema.optionalKey),
          title: Xml.Element(Schema.String).pipe(
            Schema.withDecodingDefaultKey(Effect.succeed(defaultNode)),
          ),
        }),
      ),
    );

    expect(Schema.decodeSync(codec)("<record/>")).toEqual({ title: "default" });
    expect(Schema.encodeSync(codec)({ title: "A" })).toBe("<record><title>A</title></record>");
  });

  it("preserves toType, toEncoded, and flip projections", () => {
    const codec = Xml.suspend(() => Xml.Element("title", Schema.String));
    const node = makeElement("title", "A");

    expect(Schema.decodeSync(Schema.toType(codec))("A")).toBe("A");
    expect(Schema.decodeSync(Schema.toEncoded(codec))(node)).toBe(node);
    expect(Schema.decodeSync(Schema.flip(codec))("A")).toEqual(node);
    expect(Schema.encodeSync(Schema.flip(codec))(node)).toBe("A");
  });

  it("honors errors: 'all' and reportInput for independent field failures", () => {
    const digits = Schema.String.check(Schema.isPattern(/^ok-/u));
    const codec = Xml.Document(
      Xml.Element(
        "record",
        Xml.Struct({ first: Xml.Element(digits), second: Xml.Element(digits) }),
      ),
    );

    const result = Schema.decodeResult(codec)(
      "<record><first>bad-one</first><second>bad-two</second></record>",
      { errors: "all", reportInput: true },
    );
    if (Result.isSuccess(result)) throw new Error("Expected failure");

    const message = Xml.formatError(result.failure);
    expect(message).toContain('["first"]');
    expect(message).toContain('["second"]');
    expect(message).toContain("bad-one");
    expect(message).toContain("bad-two");
  });

  effectIt.effect(
    "keeps concurrent document locations isolated",
    Effect.fn("test/concurrent-provenance")(function* () {
      const sentinel = new SchemaIssue.InvalidValue({ message: "shared-sentinel" });
      const sources = ["<r>0</r>", "<!--x--><r>1</r>", "<!--xxxx--><r>2</r>"];
      const expectedColumns = [1, 9, 12];

      const arrivals = yield* Effect.forEach(sources, () => Deferred.make<void>());
      const release = yield* Deferred.make<void>();

      const scalar = Schema.String.pipe(
        Schema.decodeTo(
          Schema.String,
          SchemaTransformation.transformEffect<string, string>({
            decode: (value) =>
              Deferred.succeed(arrivals[Number(value)]!, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.fail(sentinel)),
              ),
            encode: (value) => Effect.succeed(value),
          }),
        ),
      );
      const codec = Xml.Document(Xml.Element("r", scalar));

      const [results] = yield* Effect.all(
        [
          Effect.forEach(sources, (source) => Effect.result(Schema.decodeEffect(codec)(source)), {
            concurrency: "unbounded",
          }),
          Effect.forEach(arrivals, Deferred.await, { concurrency: "unbounded" }).pipe(
            Effect.andThen(Deferred.succeed(release, undefined)),
          ),
        ],
        { concurrency: "unbounded" },
      );

      for (let index = 0; index < results.length; index++) {
        const result = results[index]!;
        if (Result.isSuccess(result)) throw new Error("Expected sentinel failure");
        expect(Xml.formatError(result.failure)).toContain(`column ${expectedColumns[index]}`);
      }
    }),
  );
});
