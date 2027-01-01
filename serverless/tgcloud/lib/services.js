// The app's shared dependencies, replaceable in tests (services.llm = () => fake).
import { alertAdmins } from './admin.js';
import { createLlm } from './llm.js';

export const services = {
  /** The LLM chain; a provider answering 401/403/404 (bad key, retired model) alerts the admins. */
  llm: () => createLlm({
    onProblem: ({ provider, status, error }) =>
      alertAdmins(`llm-${provider}`, `⚠️ LLM provider ${provider} answered ${status}: ${error.slice(0, 300)}\nCheck its key in lib/secrets.js or its model id in lib/config.js. It is skipped for now.`),
  }),
};
