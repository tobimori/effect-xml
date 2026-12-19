import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import type { XmlChild, XmlElement } from "../encoding/element.ts";
import type { CodecName, ResolvedCodecName } from "./codec-name.ts";

const PlacementAnnotation = "effect-xml/placement";

export interface PlacementToken {}

export interface AttributePlacement {
  readonly kind: "attribute";
  readonly name: CodecName;
  readonly token: PlacementToken;
}

export interface ElementPlacement {
  readonly kind: "element";
  readonly name: CodecName;
  readonly token: PlacementToken;
}

export interface TextPlacement {
  readonly kind: "text";
}

export interface UnionPlacement {
  readonly kind: "union";
  readonly members: ReadonlyArray<SingleChildPlacement>;
}

export interface StructPlacement {
  readonly kind: "struct";
}

export interface StructUnionPlacement {
  readonly kind: "struct-union";
  readonly members: ReadonlyArray<StructPlacement | StructUnionPlacement>;
}

export interface SuspendPlacement {
  readonly kind: "suspend";
  readonly resolve: () => Placement | undefined;
}

export type ConcreteChildPlacement = ElementPlacement | TextPlacement;

export type SingleChildPlacement = ConcreteChildPlacement | UnionPlacement | SuspendPlacement;

export interface ArrayPlacement {
  readonly kind: "array";
  readonly item: SingleChildPlacement;
}

export interface TuplePlacement {
  readonly kind: "tuple";
  readonly items: ReadonlyArray<SingleChildPlacement>;
}

export type Placement =
  | AttributePlacement
  | SingleChildPlacement
  | ArrayPlacement
  | TuplePlacement
  | StructPlacement
  | StructUnionPlacement
  | { readonly kind: "document" };

export interface EncodedAttribute {
  readonly name: ResolvedCodecName;
  readonly value: string;
}

export interface ElementContent {
  readonly element?: XmlElement;
  readonly attributes: ReadonlyArray<EncodedAttribute>;
  readonly children: ReadonlyArray<XmlChild>;
}

export type Encodes<A> = Schema.Constraint & { readonly Encoded: A };
export type StructField = Encodes<XmlChild | ReadonlyArray<XmlChild> | undefined>;
export type ArrayItem = Encodes<XmlChild>;
export type TupleItem = Encodes<XmlChild>;
export type ChildUnionMember = Encodes<XmlChild>;
export type StructUnionMember = Encodes<ElementContent>;
export type DocumentRoot = Encodes<XmlElement>;

/** Produces the declaration annotation used by XML-aware lazy boundaries. */
export const placementAnnotations = (placement: Placement) => ({
  [PlacementAnnotation]: placement,
});

/** Adds XML placement to the final encoded AST of a declaration. */
export const encoded = <A>(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the Schema.declare parsing boundary.
  is: (input: unknown) => input is A,
  placement: Placement,
): Schema.declare<A> => Schema.declare(is, placementAnnotations(placement));

/** Retains String as the structural encoded leaf while attaching XML placement. */
export const encodedString = (placement: Placement) =>
  Schema.String.annotate(placementAnnotations(placement));

const annotationPlacement = (ast: SchemaAST.AST): Placement | undefined => {
  const value = ast.annotations?.[PlacementAnnotation];
  if (!Predicate.isObject(value) || !Predicate.hasProperty(value, "kind")) return undefined;
  if (
    value.kind !== "attribute" &&
    value.kind !== "element" &&
    value.kind !== "text" &&
    value.kind !== "array" &&
    value.kind !== "tuple" &&
    value.kind !== "union" &&
    value.kind !== "struct-union" &&
    value.kind !== "suspend" &&
    value.kind !== "struct" &&
    value.kind !== "document"
  ) {
    return undefined;
  }
  return value as Placement;
};

/** Resolves XML placement through public encoded AST links without forcing suspensions. */
export const getPlacement = (schema: Schema.Constraint): Placement | undefined => {
  const seen = new Set<SchemaAST.AST>();

  const visit = (ast: SchemaAST.AST): Placement | undefined => {
    if (seen.has(ast)) return undefined;
    seen.add(ast);

    const encodedAst = SchemaAST.toEncoded(ast);
    const placement = annotationPlacement(encodedAst);
    if (placement !== undefined) return placement;

    if (SchemaAST.isSuspend(encodedAst)) return undefined;
    if (SchemaAST.isDeclaration(encodedAst) && encodedAst.typeParameters.length === 1) {
      return visit(encodedAst.typeParameters[0]!);
    }
    if (SchemaAST.isUnion(encodedAst)) {
      const members = encodedAst.types.filter((member) => !SchemaAST.isUndefined(member));
      return members.length === 1 ? visit(members[0]!) : undefined;
    }
    return undefined;
  };

  return visit(schema.ast);
};

export const isSingleChildPlacement = (placement: Placement): placement is SingleChildPlacement =>
  placement.kind === "element" ||
  placement.kind === "text" ||
  placement.kind === "union" ||
  placement.kind === "suspend";

export const isStructContentPlacement = (
  placement: Placement,
): placement is StructPlacement | StructUnionPlacement =>
  placement.kind === "struct" || placement.kind === "struct-union";

export interface ChildPlacementResolution {
  readonly placements: ReadonlyArray<ConcreteChildPlacement>;
  readonly complete: boolean;
}

/** Flattens union and lazy child placement only when execution explicitly requests it. */
export const resolveChildPlacements = (
  placement: SingleChildPlacement,
  resolveSuspended: boolean,
): ChildPlacementResolution => {
  interface Work {
    readonly placement?: SingleChildPlacement;
    readonly exit?: SuspendPlacement;
  }

  const placements: Array<ConcreteChildPlacement> = [];
  const work: Array<Work> = [{ placement }];
  const activeSuspensions = new Set<SuspendPlacement>();
  let complete = true;

  while (work.length > 0) {
    const current = work.pop()!;
    if (current.exit !== undefined) {
      activeSuspensions.delete(current.exit);
      continue;
    }
    const child = current.placement!;
    if (child.kind === "union") {
      for (let index = child.members.length - 1; index >= 0; index--) {
        work.push({ placement: child.members[index]! });
      }
      continue;
    }
    if (child.kind === "suspend") {
      if (!resolveSuspended || activeSuspensions.has(child)) {
        complete = false;
        continue;
      }
      const resolved = child.resolve();
      if (resolved === undefined || !isSingleChildPlacement(resolved)) {
        complete = false;
      } else {
        activeSuspensions.add(child);
        work.push({ exit: child }, { placement: resolved });
      }
      continue;
    }
    placements.push(child);
  }

  return { placements, complete };
};

/** Resolves only transparent suspension aliases, leaving unions and content operators intact. */
export const resolveSuspendedPlacement = (placement: Placement) => {
  const active = new Set<SuspendPlacement>();
  let current: Placement | undefined = placement;
  while (current?.kind === "suspend") {
    if (active.has(current)) return undefined;
    active.add(current);
    current = current.resolve();
  }
  return current;
};

/** Reports whether the final encoded boundary accepts a standalone undefined value. */
export const acceptsEncodedUndefined = (schema: Schema.Constraint) => {
  const seen = new Set<SchemaAST.AST>();

  const visit = (ast: SchemaAST.AST): boolean => {
    if (seen.has(ast)) return false;
    seen.add(ast);

    const encodedAst = SchemaAST.toEncoded(ast);
    if (SchemaAST.isUndefined(encodedAst)) return true;
    if (SchemaAST.isSuspend(encodedAst)) return false;
    if (SchemaAST.isDeclaration(encodedAst) && encodedAst.typeParameters.length === 1) {
      return visit(encodedAst.typeParameters[0]!);
    }
    return SchemaAST.isUnion(encodedAst) && encodedAst.types.some(visit);
  };

  return visit(schema.ast);
};

export const isElementContent = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the Schema.declare parsing boundary.
  input: unknown,
): input is ElementContent =>
  Predicate.isObject(input) &&
  Predicate.hasProperty(input, "attributes") &&
  globalThis.Array.isArray(input.attributes) &&
  Predicate.hasProperty(input, "children") &&
  globalThis.Array.isArray(input.children);
