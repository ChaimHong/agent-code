import { layout, run } from "herdr";

function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findNode(child, id);
      if (hit) return hit;
    }
  }
  return null;
}

export async function handleLink(click) {
  const { link } = click ?? {};
  if (!link?.path) return "pass";

  const root = layout();
  const panel = findNode(root, "panel");
  if (!panel) return "pass";

  if (panel.hidden) {
    run("layout.show", { id: "panel" });
  }

  const payload = link.line
    ? JSON.stringify({
        path: link.path,
        line: link.line,
        ...(link.column ? { column: link.column } : {}),
      })
    : link.path;

  run(`ac-workspace.open:${payload}`);
  return "handled";
}
