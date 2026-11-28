// Genera services/datos/permisos_todos.json desde el catálogo de permisos (src/modules/sistema/permisosCatalogo.ts):
// todos los módulos con todas sus acciones marcadas. Lo usa el rol «Sistemas» que nace con cada empresa nueva (todo marcado, sin ser administrador).
// Ejecutar de nuevo cuando se agregue un módulo al catálogo:  node scripts/generar_permisos_sistemas.js
const fs = require('fs'), path = require('path');
const raiz = path.join(__dirname, '..');
const ts = fs.readFileSync(path.join(raiz, 'src/modules/sistema/permisosCatalogo.ts'), 'utf8');
const permisos = {};
for (const m of ts.matchAll(/\{\s*grupo:\s*'[^']*',\s*key:\s*'([^']+)'[^}]*?lcad:\s*(true|false)(?:,\s*aprobar:\s*(true))?/g)) {
  permisos[m[1]] = m[2] === 'true' ? { l: 1, c: 1, e: 1, d: 1, ...(m[3] ? { a: 1 } : {}) } : { l: 1 };
}
if (Object.keys(permisos).length < 60) throw new Error('el catálogo se leyó incompleto: ' + Object.keys(permisos).length);
fs.mkdirSync(path.join(raiz, 'services/datos'), { recursive: true });
fs.writeFileSync(path.join(raiz, 'services/datos/permisos_todos.json'), JSON.stringify(permisos, null, 1) + '\n');
console.log('módulos con todo marcado:', Object.keys(permisos).length);
