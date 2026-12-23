const path = require("node:path");
const Mocha = require("mocha");

exports.run = function run() {
  return new Promise((resolve, reject) => {
    const mocha = new Mocha({
      ui: "bdd",
      color: true,
      timeout: 20000,
      reporter: "spec",
    });
    mocha.addFile(path.resolve(__dirname, "out", "extension.test.js"));
    mocha.run((failures) => {
      if (failures > 0) {
        reject(new Error(`${failures} extension test(s) failed`));
      } else {
        resolve();
      }
    });
  });
};
