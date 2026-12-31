/** OpenID providers use issuer discovery. OAuth providers have fixed service endpoints. */
export const choices=[
    {id:'google',name:'Google',issuer:'https://accounts.google.com'},
    {id:'microsoft',name:'Microsoft',issuer:'https://login.microsoftonline.com/TENANT/v2.0'},
    {id:'github',name:'GitHub',issuer:'https://github.com'},
    {id:'gitlab',name:'GitLab',issuer:'https://gitlab.com'},
    {id:'okta',name:'Okta',issuer:'https://ORG.okta.com/oauth2/default'},
    {id:'auth0',name:'Auth0',issuer:'https://TENANT.auth0.com/'},
    {id:'keycloak',name:'Keycloak',issuer:'https://HOST/realms/REALM'},
    {id:'cognito',name:'Amazon Cognito',issuer:'https://cognito-idp.REGION.amazonaws.com/POOL'},
    {id:'linkedin',name:'LinkedIn',issuer:'https://www.linkedin.com/oauth'},
    {id:'discord',name:'Discord',issuer:'https://discord.com'},
    {id:'custom',name:'OpenID Connect',issuer:''}
]
export interface IdentityPolicy {
    id:string;name:string;issuer:string;clientId:string;enabled:boolean;allowNew:boolean
    domains:string[];linkExisting:boolean;trustEmail:boolean;hasSecret?:boolean;secret?:string
    managed?:boolean;changed?:string;editor?:string
}
export interface DirectorySettings {providers:IdentityPolicy[];origin:string;canWrite:boolean}
