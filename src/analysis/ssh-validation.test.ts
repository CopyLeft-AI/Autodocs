import { expect, test } from 'bun:test'
import type { SshConfig } from '../../shared-types/models'
import { ssh_gguf, ssh_model_name, ssh_target } from './ssh-validation'

const profile: SshConfig = { host: 'inference-alias', user: '', port: 22, auth: 'agent', engine: 'ollama' }

test('SSH destinations permit aliases and IP addresses but reject options and invalid authentication', () => {
    expect(ssh_target(profile)).toBe('inference-alias')
    expect(ssh_target({ ...profile, host: '[2001:db8::1]', user: 'inference', port: 2202 })).toBe('2001:db8::1')
    expect(() => ssh_target({ ...profile, host: '-oProxyCommand=command' })).toThrow('alias or IP')
    expect(() => ssh_target({ ...profile, user: 'test;command' })).toThrow('SSH user name')
    expect(() => ssh_target({ ...profile, auth: 'password', secret: 'example\nsecond line' })).toThrow('line breaks')
    expect(() => ssh_target({ ...profile, auth: 'key' })).toThrow('SSH credential')
})

test('SSH inference takes model names and HTTPS GGUF links without embedded credentials', () => {
    expect(ssh_model_name('library/qwen:4b')).toBe('library/qwen:4b')
    expect(ssh_gguf('https://models.example.test/path/model.gguf?download=true')).toBe('https://models.example.test/path/model.gguf?download=true')
    expect(() => ssh_model_name('model;command')).toThrow('model name')
    expect(() => ssh_gguf('http://models.example.test/model.gguf')).toThrow('public HTTPS')
    expect(() => ssh_gguf('https://user:password@models.example.test/model.gguf')).toThrow('without credentials')
    expect(() => ssh_gguf('https://models.example.test/model.gguf?token=hidden')).toThrow('without credentials')
})
