import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { isName, type Name } from "../namespace/name.ts";
import { codecNameFrom, type CodecName } from "./codec-name.ts";
import { encodedString, type PlacementToken } from "./metadata.ts";
import { scalar, validateXmlCharacters } from "./scalar.ts";

/** Places a scalar schema in an XML attribute. */
export function Attribute<S extends Schema.Constraint>(
  schema: S,
): Schema.Codec<S["Type"], string, S["DecodingServices"], S["EncodingServices"]>;
export function Attribute<S extends Schema.Constraint>(
  name: string | Name,
  schema: S,
): Schema.Codec<S["Type"], string, S["DecodingServices"], S["EncodingServices"]>;
export function Attribute<S extends Schema.Constraint>(
  nameOrSchema: string | Name | S,
  maybeSchema?: S,
): Schema.Codec<S["Type"], string, S["DecodingServices"], S["EncodingServices"]> {
  return makeAttribute({}, nameOrSchema, maybeSchema);
}

/** @internal Builds a namespace-factory attribute without changing the public constructor. */
export const attributeWithNameDefaults = <S extends Schema.Constraint>(
  defaults: CodecName,
  nameOrSchema: string | S,
  maybeSchema?: S,
): Schema.Codec<S["Type"], string, S["DecodingServices"], S["EncodingServices"]> =>
  makeAttribute(defaults, nameOrSchema, maybeSchema);

const makeAttribute = <S extends Schema.Constraint>(
  defaults: CodecName,
  nameOrSchema: string | Name | S,
  maybeSchema?: S,
): Schema.Codec<S["Type"], string, S["DecodingServices"], S["EncodingServices"]> => {
  const named = Predicate.isString(nameOrSchema) || isName(nameOrSchema);
  const explicitName = codecNameFrom(named ? nameOrSchema : undefined, defaults);
  if (explicitName.localName === "xmlns" && explicitName.namespaceUri === undefined) {
    throw new Error('XML attribute name "xmlns" is reserved for namespace declarations');
  }
  const schema = named ? maybeSchema! : nameOrSchema;
  const token: PlacementToken = {};
  const node = encodedString({ kind: "attribute", name: explicitName, token });

  return node.pipe(
    Schema.decodeTo(
      scalar(schema),
      SchemaTransformation.transformEffect<string, string>({
        decode: (value) => Effect.succeed(value),
        encode: (value, options) => validateXmlCharacters(value, "XML attribute value", options),
      }),
    ),
  );
};
