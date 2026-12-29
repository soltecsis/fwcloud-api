/*
    Copyright 2019 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com


    This file is part of FWCloud (https://fwcloud.net).

    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    FWCloud is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/


const Joi = require('joi');
const sharedSch = require('./shared');
const fwcError = require('../../utils/error_table');
import { PgpHelper } from '../../utils/pgp';

const credentials = Joi.object({
	customer: sharedSch.id,
	username: sharedSch.username,
	password: sharedSch.loginPassword,
	authCode: sharedSch.authCode.optional(),
	publicKey: Joi.string()
});
const secondFactor = Joi.object({
	authCode: Joi.string().pattern(/^[0-9]{6}$/)
});
const login = Joi.alternatives().try(credentials, secondFactor);

const account = Joi.object({
	customer: sharedSch.id,
	email: Joi.string().email().optional(),
	username: sharedSch.username,
	enabled: sharedSch._0_1,
	role: sharedSch.role,
	allowed_from: sharedSch.comment
});
const name = Joi.string().regex(/^[\x09-\x0D -~\x80-\xFE]{1,254}$/);
const createUser = account.append({ name, password: sharedSch.password });
const updateUser = account.append({
	user: sharedSch.id,
	customer: sharedSch.id, // Keep Joi validation order for requests with multiple invalid fields.
	name: name.optional(),
	password: sharedSch.password.optional()
});
const changePassword = Joi.object({ password: sharedSch.password });

module.exports.validate = async req => {
	let schema;

	if (req.method === 'POST' && req.url === '/user/login') {
		schema = login;
	} else if (req.method === 'POST' && req.url === '/user/logout') {
		return;
	} else if (req.url === '/user' && (req.method === 'POST' || req.method === 'PUT')) {
		const isPost = req.method === 'POST';

		if (typeof req.body.password === 'string' && req.body.password !== '') {
			try {
				const pgp = new PgpHelper(req.session?.pgp);
				req.body.password = await pgp.decrypt(req.body.password);
			} catch {
				throw fwcError.other('Invalid encrypted password');
			}
		}

		schema = isPost ? createUser : updateUser;
	} else if ((req.url === '/user/fwcloud' && req.method === 'POST') || (req.url === '/user/fwcloud/del' && req.method === 'PUT')) {
		schema = Joi.object().keys({ user: sharedSch.id, fwcloud: sharedSch.id });
	} else if (req.method === 'PUT') {
		switch (req.url) {
			case '/user/get':
				schema = Joi.object().keys({ customer: sharedSch.id, user: sharedSch.id.optional() });
				break;
			case '/user/del':
			case '/user/restricted':
				schema = Joi.object().keys({ customer: sharedSch.id, user: sharedSch.id });
				break;
			case '/user/fwcloud/get':
				schema = Joi.object().keys({ user: sharedSch.id });
				break;
			case '/user/changepass':
				schema = changePassword;
				break;
			default:
				throw fwcError.BAD_API_CALL;
		}
	} else {
		throw fwcError.BAD_API_CALL;
	}

	try {
		await schema.validateAsync(req.body, sharedSch.joiValidationOptions);
	} catch (error) {
		// Joi includes rejected values in details, including nested login alternatives.
		if (schema === login) throw fwcError.other('Invalid login parameters');
		if (error.details?.some(detail => detail.path[0] === 'password')) {
			throw fwcError.other('Password must contain 8–64 characters, including an uppercase letter, a lowercase letter, a digit and a punctuation mark or symbol.');
		}
		// Joi's _original contains the full request even when another field fails.
		if (Object.hasOwn(req.body, 'password')) {
			throw fwcError.other('Invalid user parameters');
		}
		throw error;
	}
};
