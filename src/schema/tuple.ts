import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import {
  getPlacement,
  isSingleChildPlacement,
  placementAnnotations,
  type SingleChildPlacement,
  type TupleItem,
} from "./metadata.ts";
import { orderedCollection } from "./ordered-content.ts";
import { guardDescent, guardProduct } from "./path-guard.ts";

type RequiredTupleItem<S extends TupleItem> = S["~encoded.optionality"] extends "optional"
  ? never
  : S;
type TupleItems = ReadonlyArray<TupleItem>;

/** Maps a fixed sequence of XML child codecs in declaration order. */
export const Tuple = <const Items extends TupleItems>(items: {
  readonly [Key in keyof Items]: RequiredTupleItem<Items[Key]>;
}): Schema.Codec<
  Schema.Tuple.Type<Items>,
  Schema.Tuple.Encoded<Items>,
  Schema.Tuple.DecodingServices<Items>,
  Schema.Tuple.EncodingServices<Items>
> => {
  const itemList = items as Items;
  const placements: Array<SingleChildPlacement> = [];
  for (const item of itemList) {
    if (SchemaAST.isOptional(SchemaAST.toEncoded(item.ast))) {
      throw new Error("Xml.Tuple items cannot use encoded optional-key placement");
    }
    const placement = getPlacement(item);
    if (placement === undefined || !isSingleChildPlacement(placement)) {
      throw new Error("Xml.Tuple requires single XML child codecs with retained placement");
    }
    placements.push(placement);
  }
  const guardedItems = itemList.map(guardDescent) as {
    readonly [Key in keyof Items]: ReturnType<typeof guardDescent<Items[Key]>>;
  };
  const target = guardProduct(Schema.Tuple(guardedItems)) as Schema.Codec<
    Schema.Tuple.Type<Items>,
    Schema.Tuple.Encoded<Items>,
    Schema.Tuple.DecodingServices<Items>,
    Schema.Tuple.EncodingServices<Items>
  >;
  const encodedItems = itemList.map((item) => Schema.toEncoded(item));
  const raw = Schema.make(
    Schema.Tuple(encodedItems).annotate(placementAnnotations({ kind: "tuple", items: placements }))
      .ast,
  ) as Schema.Codec<Schema.Tuple.Encoded<Items>, Schema.Tuple.Encoded<Items>>;
  return orderedCollection(raw, target);
};
