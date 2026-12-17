try {
  console.log("express:", require.resolve("express"));
} catch (e) {
  console.log("MISSING express");
}
try {
  console.log("nest common:", require.resolve("@nestjs/common"));
} catch (e) {
  console.log("MISSING @nestjs/common");
}
const fs = require("fs");
console.log("node_modules entries:", fs.readdirSync("/app/node_modules").length);
try {
  console.log("@nestjs entries:", fs.readdirSync("/app/node_modules/@nestjs").length);
} catch (e) {
  console.log("@nestjs dir missing");
}
