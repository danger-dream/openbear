const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const gen=path.join(root,'.generated');
fs.mkdirSync(gen,{recursive:true});
const logo=fs.readFileSync(path.join(root,'../web/src/components/BearLogo.vue'),'utf8').match(/src="(\/assets\/brand\/[\w.-]+\.png)"/)[1];
fs.copyFileSync(path.join(root,'../web/public',logo),path.join(gen,'icon.png'));
fs.copyFileSync(path.join(root,'../web/src/theme-tokens.css'),path.join(gen,'theme.css'));
