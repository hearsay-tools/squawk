import { cardKindsSealed, registerCardKind } from '../../core/card-kind-registry.ts';
import { mergePrCardKind } from './merge-pr-card.ts';

if (!cardKindsSealed()) registerCardKind(mergePrCardKind);
