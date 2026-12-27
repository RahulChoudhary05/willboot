require("fs").mkdirSync("build",{recursive:true});require("fs").writeFileSync("build/addon.js","module.exports={save:x=>\"saved \"+x}")
