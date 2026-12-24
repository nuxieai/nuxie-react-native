/**
 * Expo Config Plugin entrypoint for Host-App QR Code Preview Links:
 *   plugins: [["@nuxie/react-native/preview-plugin", { scheme: "myapp", previewSubdomain: "acme" }]]
 */
const { withNuxiePreview } = require('./app.plugin.cjs');

module.exports = withNuxiePreview;
