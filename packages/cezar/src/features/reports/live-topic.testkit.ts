import { liveTopicsSealed, registerLiveTopic, sealLiveTopics } from '../../core/live-topic-registry.ts';
import { reportsLiveTopic } from './live-topic.ts';

// Registers the bundled reports live topic and seals the live topic registry for tests that
// construct `createApp` directly without `bootRuntime()`.
if (!liveTopicsSealed()) {
  registerLiveTopic(reportsLiveTopic);
  sealLiveTopics();
}
