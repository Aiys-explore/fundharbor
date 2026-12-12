const path=require('path'),fs=require('fs'),es=require('esbuild');
const out=path.join(__dirname,'../app/static');
const result=es.buildSync({entryPoints:[path.join(__dirname,'app.jsx')],bundle:true,write:false,outfile:path.join(out,'ui.js'),legalComments:'inline',
 nodePaths:(process.env.NODE_PATH||'').split(path.delimiter),metafile:true,minify:true,charset:'utf8',define:{'process.env.NODE_ENV':'"production"'}});
const read=p=>fs.readFileSync(p,'utf8');
const licenses=new Set(), modules=new Map(), sha=txt=>require('node:crypto').createHash('sha256').update(txt,'utf8').digest('hex');
for(const f of [...Object.keys(result.metafile.inputs), require.resolve('tailwindcss/theme.css')]){
 let dir=path.dirname(path.resolve(f)), recorded=false;
 if(!dir.split(path.sep).includes('node_modules')) continue;
 while(dir!==path.dirname(dir)&&dir.split(path.sep).includes('node_modules')){
   const file=fs.readdirSync(dir).find(x=>/^licen[cs]e(?:\..*)?$/i.test(x));
   if(file&&fs.existsSync(path.join(dir,'package.json'))){
     const pkg=JSON.parse(read(path.join(dir,'package.json')));
     const body=read(path.join(dir,file));
     licenses.add(body);
     modules.set(pkg.name+'@'+pkg.version,{package:pkg.name,version:pkg.version,license:pkg.license,notice:file,sha256:sha(body)});
     recorded=true;break;
   }
   dir=path.dirname(dir);
 }
 if(!recorded)throw Error('Check license for '+f);
}
const inventory=[...modules.values()].sort((a,b)=>a.package<b.package?-1:a.package>b.package?1:0);
fs.writeFileSync(path.join(__dirname,'../licenses/ui-packages.json'),JSON.stringify(inventory,null,2)+'\n');
const js=result.outputFiles.find(x=>x.path.endsWith('.js')).text,css=result.outputFiles.filter(x=>x.path.endsWith('.css')).map(x=>x.text).join('\n');
fs.writeFileSync(path.join(out,'ui.js'),js);
fs.writeFileSync(path.join(out,'licenses.txt'),[...licenses].join('\n\n'));
fs.writeFileSync(path.join(out,'ui.css'),read(require.resolve('tailwindcss/theme.css')).replace('@theme default',':root')+'\n'+['style.css','accounting.css','deals.css'].map(f=>read(path.join(__dirname,f))).concat(css).join('\n'));
console.log(result.outputFiles[0].text.length,licenses.size,'licenses')
