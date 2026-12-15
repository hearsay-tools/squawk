import { cockpitSource } from './screen-source.ts';
import { child, children, nameOf, stringOf, type AstRule, type EsNode } from './ast-rule.ts';
import { findLexicalDeclarator } from './owner-rule.ts';

/**
 * Cockpit features share the managed topic WebSocket (`packages/web/src/api/topic-socket.ts`),
 * live preview socket (`packages/web/src/api/preview-socket.ts`), and single workspace SSE stream
 * (`packages/web/src/api/global-events.tsx`) instead of opening ad-hoc sockets.
 */
const WS_MESSAGE =
  'Do not open an ad-hoc WebSocket in the cockpit: subscribe to a topic through packages/web/src/api/topic-socket.ts (only preview-socket.ts owns the binary preview stream) (hearsay-tools/squawk#4917).';
const SSE_MESSAGE =
  'Do not open an ad-hoc EventSource in the cockpit: reuse the single workspace SSE connection in packages/web/src/api/global-events.tsx (hearsay-tools/squawk#4917).';

const WS_OWNERS = new Set(['packages/web/src/api/topic-socket.ts', 'packages/web/src/api/preview-socket.ts']);
const SSE_OWNERS = new Set(['packages/web/src/api/global-events.tsx']);
const GLOBALS = new Set(['globalThis', 'window', 'self']);

type TransportKind = 'WebSocket' | 'EventSource';

function asTransport(name: string | undefined): TransportKind | undefined {
  return name === 'WebSocket' || name === 'EventSource' ? name : undefined;
}

function transportName(node: EsNode | undefined): TransportKind | undefined {
  if (!node) return undefined;
  const direct = asTransport(nameOf(node));
  if (direct) return direct;
  if (node.type !== 'MemberExpression') return undefined;
  if (!GLOBALS.has(nameOf(child(node, 'object')) ?? '')) return undefined;
  return asTransport(node.computed ? stringOf(child(node, 'property')) : nameOf(child(node, 'property')));
}

function destructuredTransportAlias(usage: EsNode): TransportKind | undefined {
  const local = nameOf(usage);
  if (!local) return undefined;
  const decl = findLexicalDeclarator(usage, local);
  if (!decl) return undefined;
  const id = child(decl, 'id');
  const init = child(decl, 'init');
  if (id?.type !== 'ObjectPattern' || !GLOBALS.has(nameOf(init) ?? '')) return undefined;
  for (const prop of children(id, 'properties')) {
    if (prop.type === 'Property' && nameOf(child(prop, 'value')) === local) {
      return asTransport(prop.computed ? stringOf(child(prop, 'key')) : nameOf(child(prop, 'key')));
    }
  }
  return undefined;
}

export const liveTransportOutsideOwner: AstRule = {
  name: 'live-transport-outside-owner',
  description: 'Ad-hoc WebSocket or EventSource outside cockpit transport owners',
  applies: (file) =>
    cockpitSource(file) && /\.tsx?$/.test(file) && !/\.(?:test|testkit)\.tsx?$/.test(file),
  create(report, context) {
    const canWs = WS_OWNERS.has(context.file);
    const canSse = SSE_OWNERS.has(context.file);
    const flag = (node: EsNode, kind: TransportKind | undefined) => {
      if (kind === 'WebSocket' && !canWs) report(node, WS_MESSAGE);
      if (kind === 'EventSource' && !canSse) report(node, SSE_MESSAGE);
    };
    return {
      NewExpression(node) {
        const callee = child(node, 'callee');
        // Member expressions on globalThis/window/self are reported once by MemberExpression.
        if (callee?.type === 'Identifier') flag(node, transportName(callee) ?? destructuredTransportAlias(callee));
      },
      MemberExpression(node) {
        flag(node, transportName(node));
      },
    };
  },
};
