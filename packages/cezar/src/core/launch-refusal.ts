/** How the message of a refused Agents login starts. */
export const AGENTS_LOGIN_REFUSED = 'The session did not start. The Agents login';

/** The error of a runner whose own settings do not let the Agents login reach each command. */
export const agentsLoginRefusal = (login: string, reason: string): Error => new Error(`${AGENTS_LOGIN_REFUSED} ${login} cannot be used: ${reason}`);

/** Whether a failure is a refused Agents login. Its text quotes GitHub, so `HTTP 401` or `rate limit`
 *  in it says nothing about the model provider: a person must repair the login. */
export const isAgentsLoginRefusal = (message: string): boolean => message.includes(AGENTS_LOGIN_REFUSED);
