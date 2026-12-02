// Desktop-only quit handshake. The transferred port carries an acknowledgement
// without draft data and is closed once the normal shutdown can proceed.
export const FLUSH_COMPOSER_DRAFTS = 'desktop:flush-composer-drafts';
