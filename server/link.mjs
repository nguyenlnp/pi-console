// Prints the link that opens Pi Console in a browser with its access token (npm run link).
import { loadToken, accessLink } from './auth.mjs';
import { consolePort } from './util.mjs';

console.log(accessLink(loadToken(), consolePort()));
