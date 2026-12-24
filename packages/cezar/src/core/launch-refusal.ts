/** How the message of a refused Agents login starts. */
export const AGENTS_LOGIN_REFUSED = 'The session did not start. The Agents login';

/** Whether a failure is a refused Agents login. Its text quotes GitHub, so `HTTP 401` or `rate limit`
 *  in it says nothing about the model provider: a person must repair the login. */
export const isAgentsLoginRefusal = (message: string): boolean => message.includes(AGENTS_LOGIN_REFUSED);
