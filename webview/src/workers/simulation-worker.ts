/**
 * simulation-worker.ts — d3-force simulation on a dedicated thread.
 *
 * Uses a manual tick loop (no d3 internal timer) for full control.
 * Sends positions to main thread via Float64Array transfer.
 */

import * as d3Force from 'd3-force';
import { buildClusterTree, computeRecursiveAnchors, createForceHierarchy } from '../components/neural-map/physics';

let nodes: any[] = [];
let links: any[] = [];
let simulation: any = null;
let clusterTree: any = null;
let running = false;
let loopHandle: any = null;

function getNodeRadius(node: any): number {
  return Math.max(4, Math.min(18, Math.sqrt((node.size || 100) / 50) + 3));
}

function sendPositions() {
  const buf = new Float64Array(nodes.length * 2);
  for (let i = 0; i < nodes.length; i++) {
    buf[i * 2] = nodes[i].x || 0;
    buf[i * 2 + 1] = nodes[i].y || 0;
  }
  (self as any).postMessage({ type: 'positions', buffer: buf.buffer }, [buf.buffer]);
}

// Tick at ~30fps — fast enough for smooth physics, light enough on main thread messaging
const TICK_INTERVAL = 33;

function startLoop() {
  if (loopHandle) return;
  running = true;
  function tick() {
    if (!running || !simulation) { loopHandle = null; return; }
    // Multiple micro-ticks per send for convergence speed without message spam
    const microTicks = nodes.length > 2000 ? 1 : 2;
    for (let i = 0; i < microTicks; i++) simulation.tick();
    sendPositions();
    if (simulation.alpha() > 0.001) {
      loopHandle = setTimeout(tick, TICK_INTERVAL);
    } else {
      running = false;
      loopHandle = null;
      (self as any).postMessage({ type: 'settled' });
    }
  }
  loopHandle = setTimeout(tick, 0); // first tick immediate
}

function stopLoop() {
  running = false;
  if (loopHandle) { clearTimeout(loopHandle); loopHandle = null; }
}

function buildSim(graphRadius: number) {
  clusterTree = buildClusterTree(nodes);
  computeRecursiveAnchors(clusterTree.root, 0, 0, graphRadius);

  for (const n of nodes) {
    if (n.x != null && n.y != null) continue;
    const cluster = clusterTree.nodeMap.get(n.id);
    if (cluster) {
      n.x = cluster.anchorX + (Math.random() - 0.5) * 30;
      n.y = cluster.anchorY + (Math.random() - 0.5) * 30;
    } else {
      n.x = (Math.random() - 0.5) * graphRadius;
      n.y = (Math.random() - 0.5) * graphRadius;
    }
  }

  const forceHierarchy = createForceHierarchy(nodes, clusterTree);
  const HUB_THRESHOLD = 4;
  const nc = nodes.length;

  // .stop() — NO internal timer, we tick manually
  simulation = d3Force.forceSimulation(nodes)
    .force('charge', d3Force.forceManyBody()
      .strength(nc > 2000 ? -40 : -80)
      .distanceMax(nc > 2000 ? 120 : nc > 500 ? 200 : 300))
    .force('link', d3Force.forceLink(links).id((d: any) => d.id)
      .distance((l: any) => {
        if (l._type === 'directory') return 25;
        const deg = l.target?.inDegree || 0;
        return deg >= HUB_THRESHOLD ? Math.max(30, 80 - deg * 5) : 80;
      })
      .strength((l: any) => {
        if (l._type === 'directory') return 0.5;
        const deg = l.target?.inDegree || 0;
        return deg >= HUB_THRESHOLD ? Math.min(0.4, 0.1 + deg * 0.03) : 0.1;
      }))
    .force('collision', d3Force.forceCollide()
      .radius((n: any) => Math.max(getNodeRadius(n) + 12, (n.name || '').length * 1.75 + 13))
      .strength(1.0).iterations(nc > 2000 ? 1 : nc > 500 ? 2 : 3))
    .force('hierarchy', forceHierarchy)
    .force('radial', d3Force.forceRadial(graphRadius, 0, 0).strength(0.05))
    .force('center', d3Force.forceCenter(0, 0).strength(0.02))
    .alphaDecay(0.015)
    .velocityDecay(0.4)
    .stop();
}

(self as any).onmessage = (e: MessageEvent) => {
  const msg = e.data;

  switch (msg.type) {
    case 'init': {
      nodes = msg.nodes;
      links = msg.links;
      buildSim(msg.graphRadius || 200);

      // Warm-up (synchronous)
      const ticks = Math.max(40, Math.min(80, 100 - Math.floor(nodes.length / 50)));
      for (let i = 0; i < ticks; i++) simulation.tick();
      sendPositions();

      (self as any).postMessage({ type: 'ready', nodeCount: nodes.length });

      // Reset near anchors for entrance
      for (const n of nodes) {
        const c = clusterTree.nodeMap.get(n.id);
        if (c) { n.x = c.anchorX + (Math.random() - 0.5) * 15; n.y = c.anchorY + (Math.random() - 0.5) * 15; }
        else { n.x = (Math.random() - 0.5) * 20; n.y = (Math.random() - 0.5) * 20; }
        n.vx = 0; n.vy = 0;
      }

      // Entrance: full alpha
      simulation.alpha(1).alphaTarget(0);
      startLoop();
      break;
    }

    case 'drag-start': {
      if (!simulation) break;
      const n = nodes[msg.nodeIndex];
      if (n) { n.fx = msg.x; n.fy = msg.y; }
      // Gentle reheat: connected nodes follow smoothly without wild oscillation
      simulation.alpha(Math.max(simulation.alpha(), 0.05)).alphaTarget(0.02).velocityDecay(0.6);
      startLoop();
      break;
    }

    case 'drag-move': {
      if (!simulation) break;
      const n = nodes[msg.nodeIndex];
      if (n) { n.fx = msg.x; n.fy = msg.y; }
      if (!running) { simulation.alpha(0.05); startLoop(); }
      break;
    }

    case 'drag-end': {
      if (!simulation) break;
      const n = nodes[msg.nodeIndex];
      if (n) { n.fx = null; n.fy = null; }
      // Restore normal decay, let simulation settle
      simulation.alphaTarget(0).velocityDecay(0.4);
      break;
    }

    case 'reheat': {
      if (!simulation) break;
      simulation.alpha(msg.alpha || 0.3).alphaTarget(0);
      startLoop();
      break;
    }

    case 'add-node': {
      const newNode = msg.node;
      nodes.push(newNode);
      if (msg.links) links.push(...msg.links);
      if (simulation) {
        simulation.nodes(nodes);
        simulation.force('link')?.links(links);
        // Pin existing briefly
        const pinned: any[] = [];
        for (const n of nodes) {
          if (n !== newNode && n.fx == null) { n.fx = n.x; n.fy = n.y; pinned.push(n); }
        }
        simulation.alpha(0.15).alphaTarget(0);
        startLoop();
        setTimeout(() => { for (const n of pinned) { n.fx = null; n.fy = null; } }, 500);
      }
      break;
    }

    case 'remove-node': {
      const id = msg.nodeId;
      nodes = nodes.filter(n => n.id !== id);
      links = links.filter(l => {
        const s = typeof l.source === 'object' ? l.source.id : l.source;
        const t = typeof l.target === 'object' ? l.target.id : l.target;
        return s !== id && t !== id;
      });
      if (simulation) { simulation.nodes(nodes); simulation.force('link')?.links(links); }
      (self as any).postMessage({ type: 'node-removed', nodeId: id });
      break;
    }
  }
};
