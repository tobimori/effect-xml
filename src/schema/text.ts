import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { encodedString } from "./metadata.ts";
import { scalar, validateXmlCharacters } from "./scalar.ts";

/** Places one scalar value in an XML text child node. */
export const Text = <S extends Schema.Constraint>(
  schema: S,
): Schema.Codec<S["Type"], string, S["DecodingServices"], S["EncodingServices"]> =>
  encodedString({ kind: "text" }).pipe(
    Schema.decodeTo(
      scalar(schema),
      SchemaTransformation.transformEffect<string, string>({
        decode: (text) => Effect.succeed(text),
        encode: (value, options) => validateXmlCharacters(value, "XML text", options),
      }),
    ),
  );
