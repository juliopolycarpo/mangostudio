/**
 * Most resources one propagation or removal takes. An apply sends a machine all
 * its files in one message with one deadline, and backs them up as one set, so
 * more resources are separate reviews rather than a larger request.
 */
export const PROPAGATION_PREVIEW_MAX_RESOURCES = 200;
