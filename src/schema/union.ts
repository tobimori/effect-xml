import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  elementExpandedName,
  isXmlChild,
  isXmlElement,
  type XmlChild,
} from "../encoding/element.ts";
import { hasExpandedName, resolvedCodecName } from "./codec-name.ts";
import { PlacementBindings, resolvePlacementName } from "./context.ts";
import {
  encoded,
  getPlacement,
  isElementContent,
  isSingleChildPlacement,
  isStructContentPlacement,
  placementAnnotations,
  resolveChildPlacements,
  type ChildUnionMember,
  type ConcreteChildPlacement,
  type ElementContent,
  type SingleChildPlacement,
  type StructPlacement,
  type StructUnionMember,
  type StructUnionPlacement,
} from "./metadata.ts";

const matchesConcretePlacement = (
  child: XmlChild,
  placement: ConcreteChildPlacement,
  bindings: typeof PlacementBindings.Service,
) => {
  if (placement.kind === "text") return Predicate.isString(child);
  if (!isXmlElement(child)) return false;
  const name = resolvedCodecName(placement.name) ?? resolvePlacementName(bindings, placement.token);
  return name === undefined ? undefined : hasExpandedName(elementExpandedName(child), name);
};

/** A small structural precondition which leaves the original member as the composed Type AST. */
const placementGuard = (placement: SingleChildPlacement) =>
  Schema.declareConstructor<XmlChild>()([], () => (input, ast, options) => {
    if (!isXmlChild(input)) {
      return Effect.fail(new SchemaIssue.InvalidType(ast, input, options));
    }
    return Effect.flatMap(PlacementBindings, (bindings) => {
      const resolution = resolveChildPlacements(placement, true);
      let indeterminate = !resolution.complete;
      for (const concrete of resolution.placements) {
        const match = matchesConcretePlacement(input, concrete, bindings);
        if (match === true) return Effect.succeed(input);
        if (match === undefined) indeterminate = true;
      }
      return indeterminate
        ? Effect.succeed(input)
        : Effect.fail(new SchemaIssue.InvalidType(ast, input, options));
    });
  });

const prependPlacementGuard = (member: ChildUnionMember, placement: SingleChildPlacement) =>
  placementGuard(placement).pipe(
    Schema.decodeTo(
      member,
      SchemaTransformation.transform<XmlChild, XmlChild>({
        decode: (child) => child,
        encode: (child) => child,
      }),
    ),
  );

/** Selects the first successful XML child or struct-content codec in declaration order. */
export function Union<const Members extends ReadonlyArray<ChildUnionMember>>(
  members: Members,
): Schema.Codec<
  Schema.Union<Members>["Type"],
  Schema.Union<Members>["Encoded"],
  Schema.Union<Members>["DecodingServices"],
  Schema.Union<Members>["EncodingServices"]
>;
export function Union<const Members extends ReadonlyArray<StructUnionMember>>(
  members: Members,
): Schema.Codec<
  Schema.Union<Members>["Type"],
  ElementContent,
  Schema.Union<Members>["DecodingServices"],
  Schema.Union<Members>["EncodingServices"]
>;
export function Union(
  members: ReadonlyArray<ChildUnionMember> | ReadonlyArray<StructUnionMember>,
): Schema.Codec<unknown, unknown, unknown, unknown> {
  if (members.length === 0) {
    throw new Error("Xml.Union requires at least one XML codec member");
  }

  const firstPlacement = getPlacement(members[0]!);
  if (firstPlacement !== undefined && isStructContentPlacement(firstPlacement)) {
    const structMembers = members as ReadonlyArray<StructUnionMember>;
    const placements: Array<StructPlacement | StructUnionPlacement> = [];
    for (const member of structMembers) {
      const placement = getPlacement(member);
      if (placement === undefined || !isStructContentPlacement(placement)) {
        throw new Error("Xml.Union cannot mix XML struct-content codecs with XML child codecs");
      }
      placements.push(placement);
    }
    const raw = encoded(isElementContent, { kind: "struct-union", members: placements });
    return raw.pipe(
      Schema.decodeTo(
        Schema.Union(structMembers),
        SchemaTransformation.transform<ElementContent, ElementContent>({
          decode: (content) => content,
          encode: (content) => content,
        }),
      ),
    ) as Schema.Codec<unknown, unknown, unknown, unknown>;
  }

  const childMembers = members as ReadonlyArray<ChildUnionMember>;
  const placements: Array<SingleChildPlacement> = [];
  for (const member of childMembers) {
    const placement = getPlacement(member);
    if (placement === undefined || !isSingleChildPlacement(placement)) {
      throw new Error("Xml.Union requires single XML child codecs with retained placement");
    }
    placements.push(placement);
  }
  const encodedMembers = childMembers.map((member) => Schema.toEncoded(member));
  const raw = Schema.Union(encodedMembers).annotate(
    placementAnnotations({ kind: "union", members: placements }),
  ) as Schema.Codec<XmlChild, XmlChild>;
  const guarded = childMembers.map((member, index) =>
    prependPlacementGuard(member, placements[index]!),
  );
  return raw.pipe(
    Schema.decodeTo(
      Schema.Union(guarded),
      SchemaTransformation.transform<XmlChild, XmlChild>({
        decode: (child) => child,
        encode: (child) => child,
      }),
    ),
  ) as Schema.Codec<unknown, unknown, unknown, unknown>;
}
