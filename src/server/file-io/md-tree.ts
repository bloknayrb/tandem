/**
 * Tree helpers shared by the markdown parse worker and its tests (#2610).
 * Dependency-free so the worker bundle stays the parser alone.
 */

interface TreeNode {
  position?: unknown;
  children?: TreeNode[];
}

/**
 * Delete every node's `position` (nothing downstream of the parse reads it, and
 * it is most of the tree's size on the wire) and return the tree's depth, the
 * root counting as 1. Iterative: a recursive walk overflows on exactly the
 * deep trees whose depth this measures.
 */
export function stripPositionsAndMeasureDepth(root: TreeNode): number {
  let max = 0;
  const stack: Array<[TreeNode, number]> = [[root, 1]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, depth] = next;
    delete node.position;
    if (depth > max) max = depth;
    for (const child of node.children ?? []) stack.push([child, depth + 1]);
  }
  return max;
}
