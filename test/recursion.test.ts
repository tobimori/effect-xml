import type { Xml as EncodingXml } from "effect/encoding";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import * as Xml from "../src/xml.ts";

const cycleFailure = <A>(result: Result.Result<A, Schema.SchemaError>) => {
  if (Result.isSuccess(result)) throw new Error("Expected cyclic value to be rejected");
  const message = Xml.formatError(result.failure);

  expect(message).toContain("Cyclic");
  expect(message).not.toContain("RangeError");
};

describe("recursion and cycle detection", () => {
  it("decodes and encodes a deep recursive array tree", () => {
    type Tree = ReadonlyArray<Tree>;

    let tree!: Schema.Codec<Tree, EncodingXml.Element>;
    tree = Xml.Element("n", Xml.Array(Xml.suspend(() => tree)));

    const codec = Xml.Document(tree, { maxDepth: 20_000 });
    const depth = 5_000;
    const source = "<n>".repeat(depth) + "</n>".repeat(depth);

    const decoded = Schema.decodeSync(codec)(source);
    let current = decoded;
    let count = 1;
    while (current.length > 0) {
      current = current[0]!;
      count++;
    }

    expect(count).toBe(depth);
    expect(Schema.encodeSync(codec)(decoded)).toBe(source);
  });

  it("rejects cyclic values on encode", () => {
    type Tree = ReadonlyArray<Tree>;

    let tree!: Schema.Codec<Tree, EncodingXml.Element>;
    tree = Xml.Element("n", Xml.Array(Xml.suspend(() => tree)));

    const cyclic: Array<Tree> = [];
    cyclic.push(cyclic);

    cycleFailure(Schema.encodeResult(Xml.Document(tree))(cyclic));
  });

  it("allows an acyclic DAG to reuse a shared subtree", () => {
    type Tree = ReadonlyArray<Tree>;

    let tree!: Schema.Codec<Tree, EncodingXml.Element>;
    tree = Xml.Element("n", Xml.Array(Xml.suspend(() => tree)));

    const leaf: Tree = [];
    const shared: Tree = [leaf, leaf];
    const codec = Xml.Document(tree);

    expect(Schema.encodeSync(codec)(shared)).toBe("<n><n></n><n></n></n>");
  });
});
