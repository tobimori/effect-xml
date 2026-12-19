import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  elementExpandedName,
  findAttribute,
  indexNamespacedAttributes,
  isNamespaceDeclarationKey,
  isXmlChild,
  isXmlElement,
  isXmlSpaceAttributeKey,
  type XmlChild,
  type XmlElement,
} from "../encoding/element.ts";
import { isNcName, isXmlWhitespace } from "../internal/xml-char.ts";
import {
  codecNameLabel,
  expandedNameKey,
  hasExpandedName,
  withLocalName,
  type ResolvedCodecName,
} from "./codec-name.ts";
import {
  CurrentDecodeState,
  CurrentEncodeState,
  CurrentStructDecodeIssues,
  CurrentXmlElementDecodeContext,
  locationFromProjection,
  PlacementBindings,
  type DecodeState,
  type ProjectedNode,
  type StructDecodeIssuesState,
} from "./context.ts";
import { delegate, delegateRequired } from "./delegate.ts";
import { failIssues } from "./issue.ts";
import {
  encoded,
  getPlacement,
  isElementContent,
  resolveChildPlacements,
  resolveSuspendedPlacement,
  type ArrayPlacement,
  type AttributePlacement,
  type ConcreteChildPlacement,
  type ElementContent,
  type ElementPlacement,
  type EncodedAttribute,
  type PlacementToken,
  type SingleChildPlacement,
  type StructField,
} from "./metadata.ts";
import { canonicalizeOrderedChildren, validateOrderedChildren } from "./ordered-content.ts";
import { guardProduct } from "./path-guard.ts";
import { associateSource, sourceForIssue } from "./provenance.ts";

export interface StructOptions {
  /**
   * When `true`, enforces that known child elements appear in field declaration
   * order (matching XSD `xs:sequence`). Defaults to `false`.
   */
  readonly ordered?: boolean;
}

type FieldPlacement = AttributePlacement | SingleChildPlacement | ArrayPlacement;

interface FieldSpec {
  readonly key: PropertyKey;
  readonly placement: FieldPlacement;
  readonly optional: boolean;
}

interface OwnedElementPlacement {
  readonly kind: "element";
  readonly placement: ElementPlacement;
  readonly name: ResolvedCodecName;
}

type OwnedChildPlacement =
  | OwnedElementPlacement
  | Exclude<ConcreteChildPlacement, ElementPlacement>;

interface FieldPlan {
  readonly spec: FieldSpec;
  readonly placement: FieldPlacement;
  readonly children: ReadonlyArray<OwnedChildPlacement>;
}

interface StructDispatch {
  readonly fieldPlans: ReadonlyArray<FieldPlan>;
  readonly childPlans: ReadonlyArray<FieldPlan>;
  readonly elementOwners: ReadonlyMap<string, number>;
  readonly textOwner: number | undefined;
  readonly hasNamespacedAttribute: boolean;
}

interface BranchProvenanceState {
  state?: DecodeState;
  element?: XmlElement;
  projected?: ReadonlyMap<PropertyKey, ProjectedNode>;
}

const CurrentBranchProvenance = Context.Reference<BranchProvenanceState | undefined>(
  "effect-xml/schema/CurrentBranchProvenance",
  { defaultValue: () => undefined },
);

const encodedOptional = (field: StructField) =>
  SchemaAST.isOptional(SchemaAST.toEncoded(field.ast));

const resolveAttributeName = (placement: AttributePlacement, key: PropertyKey) => {
  const localName = placement.name.localName ?? (Predicate.isString(key) ? key : undefined);
  return localName === undefined ? undefined : withLocalName(placement.name, localName);
};

const resolvedFieldPlacement = (spec: FieldSpec, resolveSuspended: boolean) => {
  const placement =
    resolveSuspended && spec.placement.kind === "suspend"
      ? resolveSuspendedPlacement(spec.placement)
      : spec.placement;
  if (
    placement === undefined ||
    placement.kind === "struct" ||
    placement.kind === "struct-union" ||
    placement.kind === "document" ||
    placement.kind === "tuple"
  ) {
    return undefined;
  }
  return placement;
};

const resolveFieldChildren = (spec: FieldSpec, resolveSuspended: boolean) => {
  const placements: Array<OwnedChildPlacement> = [];
  let error: string | undefined;
  const fieldPlacement = resolvedFieldPlacement(spec, resolveSuspended);
  if (fieldPlacement === undefined) {
    return {
      placements,
      complete: false,
      error: `Xml.Struct field ${String(spec.key)} has unresolved XML placement`,
    };
  }
  if (fieldPlacement.kind === "attribute") {
    return { placements, complete: true, error };
  }
  const childPlacement = fieldPlacement.kind === "array" ? fieldPlacement.item : fieldPlacement;
  const resolution = resolveChildPlacements(childPlacement, resolveSuspended);

  for (const placement of resolution.placements) {
    if (placement.kind !== "element") {
      placements.push(placement);
      continue;
    }
    const localName =
      placement.name.localName ?? (Predicate.isString(spec.key) ? spec.key : undefined);
    if (localName === undefined) {
      error = `Xml.Struct cannot infer an XML name from symbol field ${String(spec.key)}`;
      return { placements, complete: false, error };
    }
    if (!isNcName(localName)) {
      error = `Xml.Struct inferred XML element name ${JSON.stringify(localName)} is not an NCName`;
      return { placements, complete: false, error };
    }
    placements.push({
      kind: "element",
      placement,
      name: withLocalName(placement.name, localName),
    });
  }

  return { placements, complete: resolution.complete, error };
};

const resolveFieldPlan = (spec: FieldSpec, resolveSuspended: boolean): FieldPlan => {
  const placement = resolvedFieldPlacement(spec, resolveSuspended)!;
  return {
    spec,
    placement,
    children:
      placement.kind === "attribute" ? [] : resolveFieldChildren(spec, resolveSuspended).placements,
  };
};

const buildDispatch = (fieldPlans: ReadonlyArray<FieldPlan>): StructDispatch => {
  const childPlans: Array<FieldPlan> = [];
  const elementOwners = new Map<string, number>();
  let textOwner: number | undefined;
  let hasNamespacedAttribute = false;

  for (const plan of fieldPlans) {
    if (plan.placement.kind === "attribute") {
      if (plan.placement.name.namespaceUri !== undefined) hasNamespacedAttribute = true;
      continue;
    }
    const order = childPlans.length;
    childPlans.push(plan);
    for (const child of plan.children) {
      if (child.kind === "element") {
        elementOwners.set(expandedNameKey(child.name.namespaceUri, child.name.localName), order);
      } else {
        textOwner = order;
      }
    }
  }

  return { fieldPlans, childPlans, elementOwners, textOwner, hasNamespacedAttribute };
};

const ownershipKey = (placement: OwnedChildPlacement) => {
  if (placement.kind === "element") {
    return JSON.stringify([
      "element",
      placement.name.namespaceUri ?? null,
      placement.name.localName,
    ]);
  }
  return placement.kind;
};

const ownershipDescription = (placement: OwnedChildPlacement) =>
  placement.kind === "element"
    ? `XML element ${JSON.stringify(codecNameLabel(placement.name))}`
    : `XML ${placement.kind}`;

const ownershipConflict = (specs: ReadonlyArray<FieldSpec>, resolveSuspended: boolean) => {
  const ownership = new Map<string, PropertyKey>();

  for (const spec of specs) {
    const fieldPlacement = resolvedFieldPlacement(spec, resolveSuspended);
    if (fieldPlacement === undefined) {
      if (resolveSuspended) {
        return `Xml.Struct field ${String(spec.key)} has unresolved XML placement`;
      }
      continue;
    }
    if (fieldPlacement.kind === "attribute") {
      const name = resolveAttributeName(fieldPlacement, spec.key);
      if (name === undefined) {
        return `Xml.Struct cannot infer an XML name from symbol field ${String(spec.key)}`;
      }
      if (!isNcName(name.localName)) {
        return `Xml.Struct inferred XML attribute name ${JSON.stringify(name.localName)} is not an NCName`;
      }
      if (name.localName === "xmlns" && name.namespaceUri === undefined) {
        return 'XML attribute name "xmlns" is reserved for namespace declarations';
      }
      const key = JSON.stringify(["attribute", name.namespaceUri ?? null, name.localName]);
      const owner = ownership.get(key);
      if (owner !== undefined && owner !== spec.key) {
        return `Xml.Struct fields ${String(owner)} and ${String(spec.key)} both own XML attribute ${JSON.stringify(codecNameLabel(name))}`;
      }
      ownership.set(key, spec.key);
      continue;
    }

    const resolved = resolveFieldChildren(spec, resolveSuspended);
    if (resolved.error !== undefined) return resolved.error;
    if (resolveSuspended && !resolved.complete) {
      return `Xml.Struct field ${String(spec.key)} has unresolved recursive XML child placement`;
    }
    for (const placement of resolved.placements) {
      const key = ownershipKey(placement);
      const owner = ownership.get(key);
      if (owner !== undefined && owner !== spec.key) {
        return `Xml.Struct fields ${String(owner)} and ${String(spec.key)} both own ${ownershipDescription(placement)}`;
      }
      ownership.set(key, spec.key);
    }
  }
  return undefined;
};

const provideBindings = <Value, Error, Services>(
  bindings: ReadonlyArray<{
    readonly token: PlacementToken;
    readonly name: ResolvedCodecName;
  }>,
  effect: Effect.Effect<Value, Error, Services>,
) => {
  let provided = effect;
  for (let index = bindings.length - 1; index >= 0; index--) {
    const binding = bindings[index]!;
    const inner = provided;
    provided = Effect.flatMap(PlacementBindings, (parent) =>
      Effect.provideService(inner, PlacementBindings, { parent, ...binding }),
    );
  }
  return provided;
};

const provideFieldNames = <Value, Error, Services>(
  spec: FieldSpec,
  effect: Effect.Effect<Value, Error, Services>,
) =>
  Effect.suspend(() => {
    const fieldPlacement = resolvedFieldPlacement(spec, true);
    if (fieldPlacement?.kind === "attribute") return effect;
    const resolved = resolveFieldChildren(spec, true);
    const bindings: Array<{ readonly token: PlacementToken; readonly name: ResolvedCodecName }> =
      [];
    for (const placement of resolved.placements) {
      if (placement.kind === "element" && placement.placement.name.localName === undefined) {
        bindings.push({ token: placement.placement.token, name: placement.name });
      }
    }
    return provideBindings(bindings, effect);
  });

const bindFieldNames = (field: StructField, spec: FieldSpec): StructField =>
  delegate(
    field,
    (effect) => provideFieldNames(spec, effect),
    (effect) => provideFieldNames(spec, effect),
  );

const needsFieldNameBinding = (spec: FieldSpec) => {
  if (spec.placement.kind === "attribute") return false;
  const resolved = resolveFieldChildren(spec, false);
  return (
    !resolved.complete ||
    resolved.placements.some(
      (placement) =>
        placement.kind === "element" && placement.placement.name.localName === undefined,
    )
  );
};

const duplicateIssue = (
  key: PropertyKey,
  description: string,
  input: ReadonlyArray<XmlChild | undefined>,
  options: SchemaAST.ParseOptions,
  offendingChild: XmlChild | undefined,
  owner: XmlElement | undefined,
  state: DecodeState | undefined,
) => {
  const leaf = new SchemaIssue.InvalidValue(
    { message: `Duplicate known ${description}` },
    input,
    options,
  );
  let location =
    offendingChild !== undefined && isXmlElement(offendingChild)
      ? state?.positions.get(offendingChild)
      : undefined;
  if (location === undefined && owner !== undefined) {
    location = state?.positions.get(owner);
  }
  const located =
    location === undefined ? leaf : associateSource(leaf, { location: () => location });
  return new SchemaIssue.Pointer([key], located);
};

const optionalBareArrayIssue = <Input>(
  key: PropertyKey,
  input: Input,
  options: SchemaAST.ParseOptions,
) =>
  new SchemaIssue.Pointer(
    [key],
    new SchemaIssue.InvalidValue(
      {
        message:
          "An optional bare Xml.Array placement is ambiguous; use a required Xml.Array for zero-or-more, or an optional Xml.Element(Xml.Array(...)) wrapper when absence and an empty array must remain distinct",
      },
      input,
      options,
    ),
  );

/** Maps attributes and child-node fields through a standard Effect Struct. */
export const Struct = <const Fields extends Readonly<Record<PropertyKey, StructField>>>(
  fields: Fields,
  structOptions: StructOptions = {},
): Schema.Codec<
  Schema.Struct.Type<Fields>,
  ElementContent,
  Schema.Struct.DecodingServices<Fields>,
  Schema.Struct.EncodingServices<Fields>
> => {
  const ordered = structOptions.ordered === true;
  const specs: Array<FieldSpec> = [];
  const boundFields: Record<PropertyKey, StructField> = Object.create(null) as Record<
    PropertyKey,
    StructField
  >;

  for (const key of Reflect.ownKeys(fields)) {
    const field = fields[key]!;
    const placement = getPlacement(field);
    if (
      placement === undefined ||
      placement.kind === "struct" ||
      placement.kind === "struct-union" ||
      placement.kind === "document" ||
      placement.kind === "tuple"
    ) {
      throw new Error(`Xml.Struct field ${String(key)} has no compatible XML placement`);
    }
    const spec: FieldSpec = { key, placement, optional: encodedOptional(field) };
    specs.push(spec);
    if (needsFieldNameBinding(spec)) {
      boundFields[key] = bindFieldNames(field, spec);
    } else {
      boundFields[key] = field;
    }
  }

  const conflict = ownershipConflict(specs, false);
  if (conflict !== undefined) throw new Error(conflict);

  const isEmptyStruct = specs.length === 0;
  const optionalBareSpecs = () =>
    specs.flatMap((spec) => {
      if (!spec.optional) return [];
      const placement = resolvedFieldPlacement(spec, true);
      return placement?.kind === "array" ? [spec] : [];
    });
  const hasDynamicPlacements = specs.some((spec) => !resolveFieldChildren(spec, false).complete);
  const staticOptionalBareSpecs = hasDynamicPlacements ? undefined : optionalBareSpecs();
  const staticDispatch = hasDynamicPlacements
    ? undefined
    : buildDispatch(specs.map((spec) => resolveFieldPlan(spec, false)));
  const fieldSchema = guardProduct(Schema.Struct(boundFields));
  const raw = encoded(isElementContent, { kind: "struct" });

  const codec = raw.pipe(
    Schema.decodeTo(
      fieldSchema,
      SchemaTransformation.transformEffect({
        decode: (content, options) => {
          if (isEmptyStruct) {
            return Effect.flatMap(CurrentDecodeState, (state) =>
              Effect.flatMap(CurrentXmlElementDecodeContext, (elementContext) => {
                if (options.onExcessProperty === "error") {
                  const preservesSpace = elementContext?.preservesSpace ?? false;
                  const issues: Array<SchemaIssue.Issue> = [];
                  const ownerLocation =
                    content.element === undefined
                      ? undefined
                      : state?.positions.get(content.element);

                  const addExcess = (
                    description: string,
                    value: XmlChild | string,
                    node?: XmlElement,
                  ) => {
                    const issue = new SchemaIssue.InvalidValue(
                      { message: `Unexpected ${description} in empty XML element content` },
                      value,
                      options,
                    );
                    const location =
                      (node === undefined ? undefined : state?.positions.get(node)) ??
                      ownerLocation;
                    issues.push(
                      location === undefined
                        ? issue
                        : associateSource(issue, { location: () => location }),
                    );
                  };

                  if (content.element !== undefined) {
                    for (const key of Object.keys(content.element.attributes)) {
                      if (!isNamespaceDeclarationKey(key) && !isXmlSpaceAttributeKey(key)) {
                        addExcess(
                          `XML attribute ${JSON.stringify(key)}`,
                          content.element.attributes[key]!,
                        );
                      }
                    }
                  } else {
                    for (const attr of content.attributes) {
                      addExcess(
                        `XML attribute ${JSON.stringify(codecNameLabel(attr.name))}`,
                        attr.value,
                      );
                    }
                  }

                  for (const child of canonicalizeOrderedChildren(content.children)) {
                    if (Predicate.isString(child) && !preservesSpace && isXmlWhitespace(child)) {
                      continue;
                    }
                    if (isXmlElement(child)) {
                      addExcess(`XML element ${JSON.stringify(child.name)}`, child, child);
                    } else {
                      addExcess("text", child);
                    }
                  }

                  if (issues.length > 0)
                    return failIssues(fieldSchema.ast, issues, content, options);
                }
                return Effect.succeed({} as Schema.Struct.Encoded<typeof boundFields>);
              }),
            );
          }

          const ambiguous = staticOptionalBareSpecs ?? optionalBareSpecs();
          if (ambiguous.length > 0) {
            return failIssues(
              fieldSchema.ast,
              ambiguous.map((spec) => optionalBareArrayIssue(spec.key, content, options)),
              content,
              options,
            );
          }
          const dynamicConflict = hasDynamicPlacements ? ownershipConflict(specs, true) : undefined;
          if (dynamicConflict !== undefined) {
            return Effect.fail(
              new SchemaIssue.InvalidValue({ message: dynamicConflict }, content, options),
            );
          }
          const dispatch =
            staticDispatch ?? buildDispatch(specs.map((spec) => resolveFieldPlan(spec, true)));
          return Effect.flatMap(CurrentDecodeState, (state) =>
            Effect.flatMap(CurrentXmlElementDecodeContext, (elementContext) =>
              Effect.flatMap(CurrentStructDecodeIssues, (scope) =>
                Effect.flatMap(CurrentBranchProvenance, (branch) => {
                  const output: Record<
                    PropertyKey,
                    XmlChild | ReadonlyArray<XmlChild> | undefined
                  > = Object.create(null) as Record<
                    PropertyKey,
                    XmlChild | ReadonlyArray<XmlChild> | undefined
                  >;
                  const contentChildren = canonicalizeOrderedChildren(content.children);
                  const projected = new Map<PropertyKey, ProjectedNode>();
                  const claimedAttributeKeys = new Set<string>();
                  const claimedAttrIndices = new Set<number>();
                  const preservesSpace = elementContext?.preservesSpace ?? false;

                  const namespacedAttrIndex =
                    content.element !== undefined && dispatch.hasNamespacedAttribute
                      ? indexNamespacedAttributes(content.element)
                      : undefined;

                  // Match attributes
                  for (const { placement: fieldPlacement, spec } of dispatch.fieldPlans) {
                    if (fieldPlacement.kind !== "attribute") continue;
                    const name = resolveAttributeName(fieldPlacement, spec.key)!;
                    if (content.element !== undefined) {
                      const matched = findAttribute(content.element, name, namespacedAttrIndex);
                      if (matched !== undefined) {
                        output[spec.key] = matched.value;
                        claimedAttributeKeys.add(matched.key);
                      }
                    } else {
                      const matches: Array<number> = [];
                      for (let index = 0; index < content.attributes.length; index++) {
                        const attr = content.attributes[index];
                        if (attr !== undefined && hasExpandedName(attr.name, name)) {
                          matches.push(index);
                        }
                      }
                      const first = matches[0];
                      if (first !== undefined) {
                        output[spec.key] = content.attributes[first]!.value;
                        for (const index of matches) claimedAttrIndices.add(index);
                      }
                      if (matches.length > 1) {
                        const issue = new SchemaIssue.Pointer(
                          [spec.key],
                          new SchemaIssue.InvalidValue(
                            {
                              message: `Duplicate known XML attribute ${JSON.stringify(codecNameLabel(name))}`,
                            },
                            matches.map((index) => content.attributes[index]),
                            options,
                          ),
                        );
                        scope?.issues.push(issue);
                        if (scope !== undefined) scope.input = content;
                      }
                    }
                  }

                  // O(1) child dispatch via precomputed expanded-name map
                  const matchesByPlan = new Map<number, Array<number>>();
                  const claimedChildren = new Set<number>();
                  let maxOrderIndex = -1;

                  for (let childIndex = 0; childIndex < contentChildren.length; childIndex++) {
                    const child = contentChildren[childIndex]!;
                    let matchedOrder: number | undefined;
                    if (isXmlElement(child)) {
                      const expanded = elementExpandedName(child);
                      matchedOrder = dispatch.elementOwners.get(
                        expandedNameKey(expanded.namespaceUri, expanded.localName),
                      );
                    } else {
                      matchedOrder = dispatch.textOwner;
                    }

                    if (matchedOrder === undefined) continue;
                    const matchedPlan = dispatch.childPlans[matchedOrder]!;
                    claimedChildren.add(childIndex);

                    if (ordered && matchedOrder < maxOrderIndex) {
                      const rawIssue = new SchemaIssue.InvalidValue(
                        {
                          message: `XML child for field ${JSON.stringify(String(matchedPlan.spec.key))} appeared out of order`,
                        },
                        child,
                        options,
                      );
                      let location = isXmlElement(child) ? state?.positions.get(child) : undefined;
                      if (location === undefined && content.element !== undefined) {
                        location = state?.positions.get(content.element);
                      }
                      const located =
                        location === undefined
                          ? rawIssue
                          : associateSource(rawIssue, { location: () => location });
                      scope?.issues.push(new SchemaIssue.Pointer([matchedPlan.spec.key], located));
                      if (scope !== undefined) scope.input = content;
                      continue;
                    }

                    if (ordered) maxOrderIndex = matchedOrder;
                    let list = matchesByPlan.get(matchedOrder);
                    if (list === undefined) {
                      list = [];
                      matchesByPlan.set(matchedOrder, list);
                    }
                    list.push(childIndex);
                  }

                  // Populate child fields
                  for (let order = 0; order < dispatch.childPlans.length; order++) {
                    const plan = dispatch.childPlans[order]!;
                    const { placement: fieldPlacement, spec, children: childPlacements } = plan;
                    const matches = matchesByPlan.get(order) ?? [];

                    if (fieldPlacement.kind === "array") {
                      const values = canonicalizeOrderedChildren(
                        matches.map((index) => contentChildren[index]!),
                      );
                      output[spec.key] = values;
                      projected.set(spec.key, values);
                    } else {
                      const first = matches[0];
                      if (first !== undefined) {
                        const child = contentChildren[first]!;
                        output[spec.key] = child;
                        projected.set(spec.key, child);
                      } else if (!spec.optional && fieldPlacement.kind === "text") {
                        // Required text field on an empty element (e.g. <Amt Cur="756"/>) decodes as ""
                        output[spec.key] = "";
                      }
                      if (matches.length > 1) {
                        const description =
                          childPlacements.length === 1
                            ? ownershipDescription(childPlacements[0]!)
                            : "XML child content";
                        const issue = duplicateIssue(
                          spec.key,
                          description,
                          matches.map((index) => contentChildren[index]),
                          options,
                          contentChildren[matches[1]!],
                          content.element,
                          state,
                        );
                        scope?.issues.push(issue);
                        if (scope !== undefined) scope.input = content;
                      }
                    }
                  }

                  // Excess attributes
                  if (content.element !== undefined) {
                    for (const key of Object.keys(content.element.attributes)) {
                      if (
                        claimedAttributeKeys.has(key) ||
                        isNamespaceDeclarationKey(key) ||
                        isXmlSpaceAttributeKey(key)
                      ) {
                        continue;
                      }
                      const symbol = Symbol(`XML attribute ${key}`);
                      output[symbol] = content.element.attributes[key]!;
                    }
                  } else {
                    for (let index = 0; index < content.attributes.length; index++) {
                      if (claimedAttrIndices.has(index)) continue;
                      const attr = content.attributes[index]!;
                      const symbol = Symbol(`XML attribute ${codecNameLabel(attr.name)}`);
                      output[symbol] = attr.value;
                    }
                  }

                  // Excess children
                  for (let index = 0; index < contentChildren.length; index++) {
                    if (claimedChildren.has(index)) continue;
                    const child = contentChildren[index]!;
                    if (Predicate.isString(child) && !preservesSpace && isXmlWhitespace(child)) {
                      continue;
                    }
                    const description = isXmlElement(child) ? child.name : "Text";
                    const symbol = Symbol(`XML child ${description} ${index}`);
                    output[symbol] = child;
                    projected.set(symbol, child);
                  }

                  if (state !== undefined && content.element !== undefined) {
                    state.projections.set(content.element, projected);
                    if (branch !== undefined) {
                      branch.state = state;
                      branch.element = content.element;
                      branch.projected = projected;
                    }
                  }
                  // Symbol keys are intentional unknown properties for Struct excess handling
                  return Effect.succeed(output as Schema.Struct.Encoded<typeof boundFields>);
                }),
              ),
            ),
          );
        },
        encode: (values, options) => {
          if (isEmptyStruct) {
            if (options.onExcessProperty === "error" && Predicate.isObject(values)) {
              const keys = Reflect.ownKeys(values);
              if (keys.length > 0) {
                const issues = keys.map(
                  (key) =>
                    new SchemaIssue.Pointer(
                      [key],
                      new SchemaIssue.InvalidValue(
                        { message: `Unexpected property ${JSON.stringify(String(key))}` },
                        values,
                        options,
                      ),
                    ),
                );
                return failIssues(fieldSchema.ast, issues, values, options);
              }
            }
            return Effect.succeed({ attributes: [], children: [] });
          }

          const ambiguous = staticOptionalBareSpecs ?? optionalBareSpecs();
          if (ambiguous.length > 0) {
            return failIssues(
              fieldSchema.ast,
              ambiguous.map((spec) => optionalBareArrayIssue(spec.key, values, options)),
              values,
              options,
            );
          }
          const dynamicConflict = hasDynamicPlacements ? ownershipConflict(specs, true) : undefined;
          if (dynamicConflict !== undefined) {
            return Effect.fail(
              new SchemaIssue.InvalidValue({ message: dynamicConflict }, values, options),
            );
          }
          const dispatch =
            staticDispatch ?? buildDispatch(specs.map((spec) => resolveFieldPlan(spec, true)));
          return Effect.flatMap(CurrentEncodeState, (state) => {
            const attributes: Array<{
              readonly key: PropertyKey;
              readonly attr: EncodedAttribute;
            }> = [];
            const children: Array<XmlChild> = [];
            const issues: Array<SchemaIssue.Issue> = [];
            const encodedValues = values as {
              readonly [Key in keyof Fields]?: Fields[Key]["Encoded"];
            };

            for (const { placement: fieldPlacement, spec } of dispatch.fieldPlans) {
              const value = encodedValues[spec.key as keyof Fields];
              if (value === undefined) {
                if (!spec.optional) {
                  issues.push(
                    new SchemaIssue.Pointer(
                      [spec.key],
                      new SchemaIssue.InvalidValue(
                        { message: "A required XML placement encoded to undefined" },
                        value,
                        options,
                      ),
                    ),
                  );
                }
                continue;
              }
              if (fieldPlacement.kind === "attribute") {
                if (Predicate.isString(value)) {
                  const name = resolveAttributeName(fieldPlacement, spec.key)!;
                  attributes.push({ key: spec.key, attr: { name, value } });
                } else {
                  issues.push(
                    new SchemaIssue.Pointer(
                      [spec.key],
                      new SchemaIssue.InvalidValue(
                        { message: "Expected an encoded XML attribute string" },
                        value,
                        options,
                      ),
                    ),
                  );
                }
              } else if (fieldPlacement.kind === "array") {
                if (globalThis.Array.isArray(value) && value.every(isXmlChild)) {
                  for (const child of value) children.push(child);
                } else {
                  issues.push(
                    new SchemaIssue.Pointer(
                      [spec.key],
                      new SchemaIssue.InvalidValue(
                        { message: "Expected encoded XML children" },
                        value,
                        options,
                      ),
                    ),
                  );
                }
              } else if (fieldPlacement.kind === "text") {
                if (Predicate.isString(value)) {
                  if (value.length === 0) {
                    if (spec.optional) {
                      issues.push(
                        new SchemaIssue.Pointer(
                          [spec.key],
                          new SchemaIssue.InvalidValue(
                            {
                              message:
                                "An optional XML text field cannot encode an empty string because absence and empty text are indistinguishable",
                            },
                            value,
                            options,
                          ),
                        ),
                      );
                    }
                  } else {
                    children.push(value);
                  }
                } else {
                  issues.push(
                    new SchemaIssue.Pointer(
                      [spec.key],
                      new SchemaIssue.InvalidValue(
                        { message: "Expected encoded XML text string" },
                        value,
                        options,
                      ),
                    ),
                  );
                }
              } else if (isXmlChild(value)) {
                children.push(value);
              } else {
                issues.push(
                  new SchemaIssue.Pointer(
                    [spec.key],
                    new SchemaIssue.InvalidValue(
                      { message: "Expected one encoded XML child" },
                      value,
                      options,
                    ),
                  ),
                );
              }
            }

            if (issues.length > 0) return failIssues(fieldSchema.ast, issues, values, options);
            if (state?.sortKeys === true) {
              attributes.sort((left, right) => {
                const leftKey = String(left.key);
                const rightKey = String(right.key);
                if (leftKey < rightKey) return -1;
                if (leftKey > rightKey) return 1;
                return 0;
              });
            }
            return Effect.mapEager(
              validateOrderedChildren(children, fieldSchema.ast, options),
              (validChildren) => ({
                attributes: attributes.map(({ attr }) => attr),
                children: validChildren,
              }),
            );
          });
        },
      }),
    ),
  );

  const attachBranchProvenance = (
    issue: SchemaIssue.Issue,
    branch: BranchProvenanceState,
  ): SchemaIssue.Issue => {
    if (
      branch.state === undefined ||
      branch.element === undefined ||
      branch.projected === undefined ||
      sourceForIssue(issue) !== undefined
    ) {
      return issue;
    }
    const { state, element, projected } = branch;
    return associateSource(issue, {
      location: (path) => locationFromProjection(state, element, projected, path),
    });
  };

  const withStructuralIssues = <A, R>(
    effect: Effect.Effect<A, SchemaIssue.Issue, R>,
    options: SchemaAST.ParseOptions,
  ) => {
    const scope: StructDecodeIssuesState = { issues: [] };
    const branch: BranchProvenanceState = {};
    const scoped = Effect.provideService(
      Effect.provideService(effect, CurrentStructDecodeIssues, scope),
      CurrentBranchProvenance,
      branch,
    );
    return Effect.matchEffect(scoped, {
      onFailure: (fieldIssue) => {
        if (scope.issues.length === 0) {
          return Effect.fail(attachBranchProvenance(fieldIssue, branch));
        }
        if (options.errors !== "all") {
          return Effect.fail(attachBranchProvenance(scope.issues[0]!, branch));
        }
        const combined: [SchemaIssue.Issue, ...Array<SchemaIssue.Issue>] = [
          scope.issues[0]!,
          ...scope.issues.slice(1),
          fieldIssue,
        ];
        return Effect.fail(
          attachBranchProvenance(
            new SchemaIssue.Composite(fieldSchema.ast, combined, scope.input, options),
            branch,
          ),
        );
      },
      onSuccess: (value) =>
        scope.issues.length === 0
          ? Effect.succeed(value)
          : Effect.mapError(failIssues(fieldSchema.ast, scope.issues, scope.input, options), (i) =>
              attachBranchProvenance(i, branch),
            ),
    });
  };

  return delegateRequired(
    codec,
    (effect, options) => withStructuralIssues(effect, options),
    (effect) => effect,
  ) as Schema.Codec<
    Schema.Struct.Type<Fields>,
    ElementContent,
    Schema.Struct.DecodingServices<Fields>,
    Schema.Struct.EncodingServices<Fields>
  >;
};
