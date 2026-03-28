/**
 * physics.ts — Recursive cluster tree and force simulation utilities.
 */

// ── Recursive cluster tree for hierarchical physics ──

export function buildClusterTree(nodes: any[]) {
  const root: any = {
    dir: '_root', label: '(root)', depth: 0,
    parent: null, children: [], directNodes: [], allNodes: [],
    anchorX: 0, anchorY: 0, anchorRadius: 0,
  };
  const dirMap = new Map<string, any>();
  dirMap.set('_root', root);

  function ensureDir(dirPath: string): any {
    if (dirMap.has(dirPath)) return dirMap.get(dirPath)!;
    const parts = dirPath.split('/');
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '_root';
    const parent = ensureDir(parentPath);
    const cluster: any = {
      dir: dirPath,
      label: parts[parts.length - 1],
      depth: parts.length,
      parent,
      children: [],
      directNodes: [],
      allNodes: [],
      anchorX: 0, anchorY: 0, anchorRadius: 0,
    };
    parent.children.push(cluster);
    dirMap.set(dirPath, cluster);
    return cluster;
  }

  for (const node of nodes) {
    const dir = node.dir || '_root';
    const cluster = ensureDir(dir);
    cluster.directNodes.push(node);
  }

  function computeAllNodes(cluster: any) {
    cluster.allNodes = [...cluster.directNodes];
    for (const child of cluster.children) {
      computeAllNodes(child);
      cluster.allNodes.push(...child.allNodes);
    }
  }
  computeAllNodes(root);

  function collapseSmall(cluster: any) {
    for (const child of [...cluster.children]) collapseSmall(child);
    if (cluster.parent && cluster.allNodes.length < 2) {
      cluster.parent.directNodes.push(...cluster.directNodes);
      for (const child of cluster.children) {
        child.parent = cluster.parent;
        cluster.parent.children.push(child);
      }
      cluster.parent.children = cluster.parent.children.filter((c: any) => c !== cluster);
      dirMap.delete(cluster.dir);
    }
  }
  collapseSmall(root);
  computeAllNodes(root);

  const nodeMap = new Map<string, any>();
  function tagNodes(cluster: any) {
    for (const n of cluster.directNodes) {
      n._clusterDir = cluster.dir;
      n._clusterDepth = cluster.depth;
      nodeMap.set(n.id, cluster);
    }
    for (const child of cluster.children) tagNodes(child);
  }
  tagNodes(root);

  return { root, nodeMap, dirMap };
}

export function computeRecursiveAnchors(cluster: any, cx: number, cy: number, budget: number) {
  cluster.anchorX = cx;
  cluster.anchorY = cy;
  cluster.anchorRadius = budget;

  const items: any[] = [];
  if (cluster.directNodes.length > 0) {
    items.push({ type: 'direct', weight: Math.sqrt(cluster.directNodes.length) });
  }
  for (const child of cluster.children) {
    items.push({ type: 'cluster', cluster: child, weight: Math.sqrt(child.allNodes.length) });
  }

  if (items.length === 0) return;
  if (items.length === 1 && items[0].type === 'cluster') {
    computeRecursiveAnchors(items[0].cluster, cx, cy, budget * 0.85);
    return;
  }

  const totalWeight = items.reduce((s: number, it: any) => s + it.weight, 0) || 1;
  const orbitRadius = Math.max(20, budget * 0.45);

  items.forEach((item, i) => {
    const angle = (2 * Math.PI * i) / items.length - Math.PI / 2;
    const itemCx = cx + Math.cos(angle) * orbitRadius;
    const itemCy = cy + Math.sin(angle) * orbitRadius;
    if (item.type === 'cluster') {
      const share = item.weight / totalWeight;
      const childBudget = Math.max(20, budget * 0.5 * share * items.length);
      computeRecursiveAnchors(item.cluster, itemCx, itemCy, childBudget);
    }
  });
}

export function computeClusterGeo(cluster: any) {
  const nodes = cluster.allNodes;
  if (!nodes || nodes.length === 0) return { cx: 0, cy: 0, radius: 10, count: 0 };
  let sx = 0, sy = 0;
  for (const n of nodes) { sx += (n.x || 0); sy += (n.y || 0); }
  const cx = sx / nodes.length;
  const cy = sy / nodes.length;
  let maxDist = 0;
  for (const n of nodes) {
    const d = Math.sqrt(((n.x || 0) - cx) ** 2 + ((n.y || 0) - cy) ** 2);
    if (d > maxDist) maxDist = d;
  }
  return { cx, cy, radius: maxDist + 20, count: nodes.length };
}

/** Create the unified hierarchy force function for d3-force simulation */
export function createForceHierarchy(stNodes: any[], clusterTree: any) {
  return function forceHierarchy(alpha: number) {
    const geoCache = new Map<string, any>();
    function getGeo(cluster: any) {
      if (geoCache.has(cluster.dir)) return geoCache.get(cluster.dir);
      const geo = computeClusterGeo(cluster);
      geoCache.set(cluster.dir, geo);
      return geo;
    }

    const kGrav = alpha * 0.25;
    for (const n of stNodes) {
      if (n.x == null) continue;
      const cluster = clusterTree.nodeMap.get(n.id);
      if (!cluster) continue;
      n.vx += (cluster.anchorX - n.x) * kGrav;
      n.vy += (cluster.anchorY - n.y) * kGrav;
    }

    function processCluster(cluster: any) {
      const siblings = cluster.children;

      if (siblings.length >= 2) {
        const kRepel = alpha * 0.4;
        for (let i = 0; i < siblings.length; i++) {
          for (let j = i + 1; j < siblings.length; j++) {
            const ga = getGeo(siblings[i]);
            const gb = getGeo(siblings[j]);
            if (ga.count < 2 || gb.count < 2) continue;
            const dx = gb.cx - ga.cx;
            const dy = gb.cy - ga.cy;
            const dist = Math.sqrt(dx * dx + dy * dy) || 1;
            const minDist = ga.radius + gb.radius + 25;
            if (dist >= minDist) continue;
            const force = (minDist - dist) * kRepel / dist;
            const fx = dx * force;
            const fy = dy * force;
            for (const n of siblings[i].allNodes) { n.vx -= fx; n.vy -= fy; }
            for (const n of siblings[j].allNodes) { n.vx += fx; n.vy += fy; }
          }
        }
      }

      if (cluster.parent && cluster.allNodes.length >= 2) {
        const parentGeo = getGeo(cluster.parent);
        const childGeo = getGeo(cluster);
        const dx = childGeo.cx - parentGeo.cx;
        const dy = childGeo.cy - parentGeo.cy;
        const dist = Math.sqrt(dx * dx + dy * dy) || 0.001;
        const maxDist = Math.max(0, parentGeo.radius - childGeo.radius - 10);

        if (dist > maxDist) {
          const overshoot = dist - maxDist;
          const kContain = alpha * 0.6;
          const pull = overshoot * kContain / dist;
          const prefix = cluster.dir + '/';

          for (const n of cluster.allNodes) {
            n.vx -= dx * pull * 0.7;
            n.vy -= dy * pull * 0.7;
          }

          for (const n of cluster.parent.allNodes) {
            if (n._clusterDir !== cluster.dir && !(n._clusterDir || '').startsWith(prefix)) {
              n.vx += dx * pull * 0.3;
              n.vy += dy * pull * 0.3;
            }
          }
        }
      }

      for (const child of cluster.children) processCluster(child);
    }

    processCluster(clusterTree.root);
  };
}
