import jwt from 'jsonwebtoken';
import User from '../models/User.js';

export const protect = async (req, res, next) => {
  let token;
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    try {
      token = req.headers.authorization.split(' ')[1];
      // JWT_SECRET is validated at startup, no fallback needed
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      req.user = await User.findById(decoded.id).select('-password');
      
      if (!req.user) {
        return res.status(401).json({ message: 'User not found' });
      }
      
      next();
    } catch (error) {
      res.status(401).json({ message: 'Not authorized, token failed', error: error.message });
    }
  } else {
    res.status(401).json({ message: 'Not authorized, no token' });
  }
};

// Admin role check
export const admin = (req, res, next) => {
  if (req.user && req.user.role === 'ADMIN') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

// Role-based authorization factory
// Accepts authorize('ADMIN', 'MANAGER') or authorize(['ADMIN', 'MANAGER']).
// (The array form used to deny every role, because ['ADMIN','MANAGER'].includes('ADMIN')
//  was evaluated against [['ADMIN','MANAGER']].)
export const authorize = (...roles) => {
  const allowedRoles = roles.flat();
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        message: `Not authorized. Required roles: ${allowedRoles.join(', ')}`
      });
    }
    next();
  };
};

