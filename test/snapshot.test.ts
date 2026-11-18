import { expect, test } from "bun:test";
import { attributesFromDomSnapshot, compactSnapshot, maskPersonal, type AXNode } from "../src/agent/snapshot.ts";

const n = (nodeId: string, role: string, name: string, childIds: string[] = [], extra: Partial<AXNode> = {}): AXNode => ({
  nodeId, role: { value: role }, name: { value: name }, childIds, backendDOMNodeId: Number(nodeId) * 10, ...extra,
});

const tree: AXNode[] = [
  n("1", "RootWebArea", "Watch", ["2", "6"]),
  n("2", "generic", "", ["3"]), // nameless wrapper: collapsed
  n("3", "navigation", "Episodes", ["4", "5"], { parentId: "2" }),
  n("4", "button", "Episode 3", ["41"], { parentId: "3", properties: [{ name: "pressed", value: { value: "true" } }] }),
  n("41", "StaticText", "Episode 3", [], { parentId: "4" }), // duplicates the parent's name: dropped
  n("5", "link", "Contact me@example.com", [], { parentId: "3" }),
  n("6", "textbox", "Search", [], { parentId: "1", value: { value: "secret query" } }),
];
for (const node of tree.slice(1)) node.parentId ??= "1";

const attrs = new Map<number, Record<string, string>>([
  [40, { "data-testid": "ep-3", class: "css-1x2y3z", id: "r12ab9" }],
  [50, { href: "https://site.test/contact?ref=nav" }],
]);

test("compacts the tree with refs, stable attributes, states and masking", () => {
  const s = compactSnapshot(tree, attrs);
  expect(s.text).toBe(
    [
      '- navigation "Episodes" [ref=e1]',
      '  - button "Episode 3" [ref=e2] {data-testid=ep-3} [pressed]',
      '  - link "Contact [email]" [ref=e3] {href=/contact}',
      '- textbox "Search" [ref=e4] value="•••"',
    ].join("\n"),
  );
  expect(s.refs.get("e2")).toBe(40);
  expect(s.describe.get(40)).toEqual({ role: "button", name: "Episode 3" });
});

test("caps output and says what was omitted", () => {
  const s = compactSnapshot(tree, attrs, { maxLines: 2 });
  expect(s.text.split("\n")).toHaveLength(3);
  expect(s.text).toContain("2 more nodes omitted");
});

test("scopes to a subtree", () => {
  const s = compactSnapshot(tree, attrs, { rootBackendNodeId: 30 });
  expect(s.text.split("\n")[0]).toBe('- navigation "Episodes" [ref=e1]');
  expect(s.text).not.toContain("textbox");
});

test("masks emails and phone numbers", () => {
  expect(maskPersonal("call +1 (555) 123-4567 or a.b@c.io")).toBe("call [phone] or [email]");
});

test("reads attributes from DOMSnapshot", () => {
  const map = attributesFromDomSnapshot({
    strings: ["id", "main", "data-testid", "x"],
    documents: [{ nodes: { backendNodeId: [7, 8], attributes: [[0, 1], [2, 3]] } }],
  });
  expect(map.get(7)).toEqual({ id: "main" });
  expect(map.get(8)).toEqual({ "data-testid": "x" });
});
