import { lazy } from 'react';
import type { RutaModulo } from '../personal/rutas.tipos';
import { ADMIN, SISTEMAS } from '../../core/auth/permisos';

export const RUTAS: RutaModulo[] = [
  {
    path: 'sistema/auditoria/*',
    permisos: [ADMIN, SISTEMAS, 'mod_auditoria.ver'],
    Page: lazy(() => import('./AuditoriaPage').then(m => ({ default: m.AuditoriaPage }))),
    nav: { key: 'auditoria', label: 'Auditoría', to: '/sistema/auditoria', icon: 'History', permisos: [ADMIN, SISTEMAS, 'mod_auditoria.ver'] },
  },
  {
    path: 'sistema/usuarios/*',
    permisos: [ADMIN, SISTEMAS, 'usuarios.ver'],
    Page: lazy(() => import('./UsuariosPage').then(m => ({ default: m.UsuariosPage }))),
    nav: { key: 'usuarios', label: 'Usuarios y roles', to: '/sistema/usuarios', icon: 'UserCog', permisos: [ADMIN, SISTEMAS, 'usuarios.ver'] },
  },
  {
    path: 'sistema/integraciones/*',
    permisos: [ADMIN, SISTEMAS, 'sis_integraciones.ver'],
    Page: lazy(() => import('./IntegracionesPage').then(m => ({ default: m.IntegracionesPage }))),
    nav: { key: 'integraciones', label: 'Integraciones', to: '/sistema/integraciones', icon: 'Cog', permisos: [ADMIN, SISTEMAS, 'sis_integraciones.ver'] },
  },
  {
    path: 'sistema/empresa/*',
    permisos: [ADMIN, SISTEMAS, 'sis_empresa.ver'],
    Page: lazy(() => import('./ConfiguracionEmpresaPage').then(m => ({ default: m.ConfiguracionEmpresaPage }))),
    nav: { key: 'empresa', label: 'Empresa', to: '/sistema/empresa', icon: 'Building2', permisos: [ADMIN, SISTEMAS, 'sis_empresa.ver'] },
  },
  {
    path: 'sistema/notificaciones/*',
    permisos: [ADMIN, SISTEMAS, 'sis_notificaciones.ver'],
    Page: lazy(() => import('./NotificacionesPage').then(m => ({ default: m.NotificacionesPage }))),
    nav: { key: 'notificaciones', label: 'Notificaciones', to: '/sistema/notificaciones', icon: 'Bell', permisos: [ADMIN, SISTEMAS, 'sis_notificaciones.ver'] },
  },
  {
    path: 'sistema/api/*',
    permisos: [ADMIN, SISTEMAS, 'sis_api.ver'],
    Page: lazy(() => import('./ApiDesarrolladoresPage').then(m => ({ default: m.ApiDesarrolladoresPage }))),
    nav: { key: 'api-gateway', label: 'API y desarrolladores', to: '/sistema/api', icon: 'Code', permisos: [ADMIN, SISTEMAS, 'sis_api.ver'] },
  },
  {
    path: 'sistema/asistente-uso/*',
    permisos: [ADMIN, SISTEMAS, 'sis_ia_uso.ver'],
    Page: lazy(() => import('./AsistenteUsoPage').then(m => ({ default: m.AsistenteUsoPage }))),
    nav: { key: 'asistente-uso', label: 'Uso de la IA', to: '/sistema/asistente-uso', icon: 'Bot', permisos: [ADMIN, SISTEMAS, 'sis_ia_uso.ver'] },
  },
  {
    path: 'sistema/accesibilidad/*',
    permisos: [],
    Page: lazy(() => import('./AccesibilidadPage').then(m => ({ default: m.AccesibilidadPage }))),
    nav: { key: 'accesibilidad', label: 'Accesibilidad e idioma', to: '/sistema/accesibilidad', icon: 'Accessibility', permisos: [] },
  },
  {
    path: 'sistema/2fa/*',
    permisos: [],
    Page: lazy(() => import('./Seguridad2FAPage').then(m => ({ default: m.Seguridad2FAPage }))),
    nav: { key: '2fa', label: 'Seguridad 2FA', to: '/sistema/2fa', icon: 'KeyRound', permisos: [] },
  },
  {
    path: 'sistema/superadmin/*',
    permisos: ['administracion'],
    Page: lazy(() => import('./SuperadminEmpresasPage').then(m => ({ default: m.SuperadminEmpresasPage }))),
    nav: { key: 'superadmin', label: 'Empresas SaaS (SuperAdmin)', to: '/sistema/superadmin', icon: 'Building2', permisos: [] },
  },
];
