// Gives the browser the Google Maps key from the server's environment, so the key is never committed to GitHub.
// A Maps JavaScript key is visible in the browser by design. Protect it with website restrictions in Google Cloud.
module.exports = function handler(req, res) {
  var key = process.env.GOOGLE_MAPS_API_KEY || "";
  res.setHeader("Cache-Control", "no-store");
  if (!key) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "not-configured" }));
    return;
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ key: key }));
};
