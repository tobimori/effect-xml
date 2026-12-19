import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import {
  getPlacement,
  isSingleChildPlacement,
  placementAnnotations,
  type ArrayItem,
} from "./metadata.ts";
import { orderedCollection } from "./ordered-content.ts";
import { guardDescent, guardProduct } from "./path-guard.ts";

type ArrayItemInput<S extends ArrayItem> = S["~encoded.optionality"] extends "optional" ? never : S;

/** Repeats one XML child codec while retaining encounter order. */
export const Array = <S extends ArrayItem>(
  item: ArrayItemInput<S>,
): Schema.Codec<
  ReadonlyArray<S["Type"]>,
  ReadonlyArray<S["Encoded"]>,
  S["DecodingServices"],
  S["EncodingServices"]
> => {
  if (SchemaAST.isOptional(SchemaAST.toEncoded(item.ast))) {
    throw new Error("Xml.Array items cannot use encoded optional-key placement");
  }
  const placement = getPlacement(item);
  if (placement === undefined || !isSingleChildPlacement(placement)) {
    throw new Error("Xml.Array requires a single XML child codec with retained placement");
  }
  const raw = Schema.Array(Schema.toEncoded(item)).annotate(
    placementAnnotations({ kind: "array", item: placement }),
  ) as Schema.Codec<ReadonlyArray<S["Encoded"]>, ReadonlyArray<S["Encoded"]>>;
  return orderedCollection(raw, guardProduct(Schema.Array(guardDescent(item))));
};
