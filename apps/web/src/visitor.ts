/**
 * A visitor to osabooks.app who is not signed in and keeps no books in this
 * browser.
 *
 * They used to land straight in invented roastery books, inside the app, with
 * a note about running OsaBooks on their own computer, and never saw the home
 * page. Now they go to the home page first, where the demo (on its own site),
 * signing in and the download are offered. The home page's own way into the
 * app carries `?open`, so it opens the sign-in rather than coming back here.
 *
 * Not on the demo site, the desktop app or a copy run on somebody's own
 * computer, not for anybody signed in, and not for books already kept in this
 * browser: those open as they always have.
 */
export interface VisitorFacts {
  protocol: string;
  hostname: string;
  search: string;
  hash: string;
  demo: boolean;
  cloudConfigured: boolean;
  signedIn: boolean;
  moved: boolean;
  keptInBrowser: boolean;
}

/** The home page, at the app's own address. */
export const HOME_PAGE = "/home/";

/** The marker the home page's way into the app carries. */
export const OPEN_MARKER = "open";

/** Whether this is a visitor to the hosted app with nothing of their own here. */
export function isHostedVisitor(f: VisitorFacts): boolean {
  return (
    f.protocol === "https:" &&
    /(^|\.)osabooks\.app$/i.test(f.hostname) &&
    !/^demo\./i.test(f.hostname) &&
    !f.demo &&
    f.cloudConfigured &&
    !f.signedIn &&
    !f.moved &&
    !f.keptInBrowser
  );
}

/**
 * Whether to send them to the home page. Not when the address carries
 * anything -- the home page's `?open`, or a sign-in coming back with its
 * token or code -- which the app has to read.
 */
export function sendToHomePage(f: VisitorFacts): boolean {
  return isHostedVisitor(f) && f.search === "" && (f.hash === "" || f.hash === "#");
}
