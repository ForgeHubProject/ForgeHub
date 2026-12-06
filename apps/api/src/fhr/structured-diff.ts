// The structured diff an FHR handler returns (FHR SPEC; mirrors
// forge/internal/handler/handler.go). ForgeHub has no handlers of its own: every
// diff it shows comes from an official FHR handler in this shape (#74).

export type ChangeKind = "added" | "removed" | "modified";

export type DiffChange = {
  path: string;
  kind: ChangeKind;
  label?: string;
  before?: unknown;
  after?: unknown;
  children?: DiffChange[];
};

export type StructuredDiff = {
  version: "1.0";
  format: string;
  changes: DiffChange[];
};
