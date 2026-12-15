'use strict';

/** Shared "is this process shutting down?" flag. /readyz reads it so load balancers stop sending traffic first. */
let draining = false;

module.exports = {
  isDraining: () => draining,
  startDraining: () => {
    draining = true;
  },
  /** tests only */
  _reset: () => {
    draining = false;
  },
};
