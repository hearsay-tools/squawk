import '../features/conversations/boot.testkit.ts';
import './every-runner.testkit.ts';
import { registerAnswerDeliveryGroup } from './conversation-answer-delivery.testkit.ts';

registerAnswerDeliveryGroup('declared-delivery');
