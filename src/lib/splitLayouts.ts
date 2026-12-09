import type { PaneSplitNode } from "../types";

export type SplitLayoutPreset = "grid" | "columns" | "rows" | "mainLeft" | "mainTop";
type Leaf = Extract<PaneSplitNode, { kind: "leaf" }>;
type Direction = Extract<PaneSplitNode, { kind: "split" }>["direction"];

function split(first: PaneSplitNode, second: PaneSplitNode, direction: Direction, ratio: number): PaneSplitNode {
  return { kind: "split", splitId: crypto.randomUUID(), direction, ratio, first, second };
}

function leaves(node: PaneSplitNode): Leaf[] {
  return node.kind === "leaf" ? [node] : [...leaves(node.first), ...leaves(node.second)];
}

export function buildBalancedSplitTree(panes: Leaf[], direction: Direction = "horizontal", alternate = true): PaneSplitNode {
  if (panes.length === 1) return panes[0];
  const middle = Math.ceil(panes.length / 2);
  const nextDirection = alternate ? (direction === "horizontal" ? "vertical" : "horizontal") : direction;
  return split(
    buildBalancedSplitTree(panes.slice(0, middle), nextDirection, alternate),
    buildBalancedSplitTree(panes.slice(middle), nextDirection, alternate),
    direction,
    middle / panes.length,
  );
}

export function arrangeSplitTree(tree: PaneSplitNode, preset: SplitLayoutPreset, activePaneId?: string): PaneSplitNode {
  if (tree.kind === "leaf") return tree;
  const panes = leaves(tree);
  switch (preset) {
    case "grid": return buildBalancedSplitTree(panes);
    case "columns": return buildBalancedSplitTree(panes, "horizontal", false);
    case "rows": return buildBalancedSplitTree(panes, "vertical", false);
    case "mainLeft":
    case "mainTop": {
      const main = panes.find((pane) => pane.paneId === activePaneId) ?? panes[0];
      const others = panes.filter((pane) => pane !== main);
      const direction = preset === "mainLeft" ? "horizontal" : "vertical";
      const rail = buildBalancedSplitTree(others, direction === "horizontal" ? "vertical" : "horizontal", false);
      return split(main, rail, direction, 0.62);
    }
  }
}

export function movePaneInTree(tree: PaneSplitNode, paneId: string, step: -1 | 1): PaneSplitNode {
  const panes = leaves(tree);
  const index = panes.findIndex((pane) => pane.paneId === paneId);
  const neighbor = panes[index + step];
  if (index < 0 || !neighbor) return tree;
  const moved = panes[index];

  function replace(node: PaneSplitNode): PaneSplitNode {
    if (node.kind === "leaf") {
      if (node.paneId === moved.paneId) return neighbor;
      if (node.paneId === neighbor.paneId) return moved;
      return node;
    }
    const first = replace(node.first);
    const second = replace(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  }

  return replace(tree);
}
